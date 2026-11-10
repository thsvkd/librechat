import React from 'react';
import userEvent from '@testing-library/user-event';
import { render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import type { TSystemOneResponse } from 'librechat-data-provider';
import { changeLanguageSafely } from '~/locales/i18n';
import SystemOneView from '../SystemOneView';

type Decision = {
  mutate: jest.Mock;
  isLoading: boolean;
  isError: boolean;
  error: unknown;
  data?: TSystemOneResponse;
};

const idle = (): Decision => ({
  mutate: jest.fn(),
  isLoading: false,
  isError: false,
  error: null,
});

let mockDecision: Decision;
let mockStartupConfig: { systemOneEnabled?: boolean; systemOneDevices?: Array<'cpu' | 'gpu'> };

jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({ data: mockStartupConfig, isLoading: false }),
  useSystemOneDecision: () => mockDecision,
}));

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, options?: Record<string, string | number>) =>
    options ? `${key}:${Object.values(options).join(',')}` : key,
  useDocumentTitle: () => undefined,
}));

jest.mock('~/hooks/Nav/useDrawerViewport', () => ({ __esModule: true, default: () => false }));

jest.mock('~/components/Chat/Menus/OpenSidebar', () => ({
  __esModule: true,
  default: () => null,
}));

const answer: TSystemOneResponse = {
  type: 'choice',
  choice: 'p1',
  confidence: 0.91,
  probabilities: { p1: 0.91, p2: 0.07, p3: 0.02 },
  input_tokens: 42,
  latency_ms: 80,
};

function renderView() {
  return render(
    <MemoryRouter initialEntries={['/system1']}>
      <Routes>
        <Route path="/system1" element={<SystemOneView />} />
        <Route path="/c/new" element={<div data-testid="new-chat" />} />
      </Routes>
    </MemoryRouter>,
  );
}

async function fillForm(user: ReturnType<typeof userEvent.setup>) {
  await user.type(screen.getByLabelText('com_system_one_record'), 'Checkout returns HTTP 500.');
  await user.type(screen.getByLabelText('com_system_one_instructions'), 'Which priority?');
  const names = screen.getAllByLabelText(/^com_system_one_option_name/);
  const descriptions = screen.getAllByLabelText(/^com_system_one_option_description/);
  await user.type(names[0], 'p1');
  await user.type(descriptions[0], 'Revenue path down');
  await user.type(names[1], 'p2');
  await user.type(descriptions[1], 'Degraded');
}

describe('SystemOneView', () => {
  beforeEach(() => {
    mockDecision = idle();
    mockStartupConfig = { systemOneEnabled: true, systemOneDevices: ['cpu', 'gpu'] };
  });

  it('sends users away when System 1 is off', () => {
    mockStartupConfig = { systemOneEnabled: false };
    renderView();
    expect(screen.getByTestId('new-chat')).toBeInTheDocument();
  });

  it('keeps Ask disabled until the question is complete, then sends the request', async () => {
    const user = userEvent.setup();
    renderView();
    const ask = screen.getByRole('button', { name: 'com_system_one_ask' });
    expect(ask).toBeDisabled();
    expect(screen.getByText('com_system_one_empty')).toBeInTheDocument();

    await fillForm(user);
    expect(ask).toBeEnabled();
    await user.click(ask);

    expect(mockDecision.mutate).toHaveBeenCalledWith({
      state: 'Checkout returns HTTP 500.',
      device: 'cpu',
      question: {
        type: 'choice',
        instructions: 'Which priority?',
        criteria: { p1: 'Revenue path down', p2: 'Degraded' },
      },
    });
  });

  it('sends a yes or no question without options', async () => {
    const user = userEvent.setup();
    renderView();
    await user.click(screen.getByRole('radio', { name: 'com_system_one_type_noul' }));
    await user.type(screen.getByLabelText('com_system_one_record'), 'Refund approved.');
    await user.type(screen.getByLabelText('com_system_one_instructions'), 'Is it final?');
    await user.click(screen.getByRole('button', { name: 'com_system_one_ask' }));

    expect(screen.queryByLabelText(/^com_system_one_option_name/)).not.toBeInTheDocument();
    expect(mockDecision.mutate).toHaveBeenCalledWith({
      state: 'Refund approved.',
      device: 'cpu',
      question: { type: 'noul', instructions: 'Is it final?' },
    });
  });

  it('shows the answer with each option and its probability', () => {
    mockDecision.data = answer;
    renderView();
    expect(screen.getByText('p1', { selector: 'p' })).toBeInTheDocument();
    expect(screen.getByText('com_system_one_confidence:91')).toBeInTheDocument();
    expect(screen.getByText('91%')).toBeInTheDocument();
    expect(screen.getByText('7%')).toBeInTheDocument();
  });

  it('explains the selected type and fills an example only while the form is empty', async () => {
    const user = userEvent.setup();
    renderView();
    expect(screen.getByText('com_system_one_type_choice_help')).toBeInTheDocument();

    await user.click(screen.getByRole('radio', { name: 'com_system_one_type_score' }));
    expect(screen.getByText('com_system_one_type_score_help')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'com_system_one_example_load' }));
    expect(screen.getByLabelText('com_system_one_record')).toHaveValue(
      'com_system_one_example_score_record',
    );
    expect(screen.getAllByLabelText(/^com_system_one_level_description/)).toHaveLength(3);
    expect(screen.getByRole('button', { name: 'com_system_one_ask' })).toBeEnabled();
    expect(
      screen.queryByRole('button', { name: 'com_system_one_example_load' }),
    ).not.toBeInTheDocument();
  });

  it('formats scores for the selected language and shows each step description', async () => {
    await changeLanguageSafely('de');
    mockDecision.data = {
      type: 'score',
      score: 1.4,
      confidence: 0.6,
      probabilities: { '1': 0.6, '2': 0.4 },
      legend: { '1': 'Low', '2': 'High' },
    };
    renderView();
    expect(screen.getByText('com_system_one_score_value:1,40')).toBeInTheDocument();
    expect(screen.getByText('1: Low')).toBeInTheDocument();
    expect(screen.getByText('2: High')).toBeInTheDocument();
    expect(screen.getByText('com_system_one_result_score')).toBeInTheDocument();
    await changeLanguageSafely('en');
  });

  it('marks the form busy while the model answers', () => {
    mockDecision.isLoading = true;
    const { container } = renderView();
    expect(container.querySelector('form')).toHaveAttribute('aria-busy', 'true');
    expect(screen.getByRole('button', { name: /com_system_one_asking/ })).toBeInTheDocument();
  });

  it('announces processing instead of showing the previous answer during a new request', () => {
    mockDecision.data = answer;
    mockDecision.isLoading = true;
    renderView();
    expect(screen.getByRole('status')).toHaveTextContent('com_system_one_asking');
    expect(screen.queryByText('p1', { selector: 'p' })).not.toBeInTheDocument();
    expect(screen.getByRole('radiogroup')).toHaveAccessibleName('com_system_one_question_type');
  });

  it.each([
    ['busy', 'com_system_one_error_busy'],
    ['timeout', 'com_system_one_error_timeout'],
    ['surprise', 'com_system_one_error_unavailable'],
  ])('explains a %s failure and offers a retry', async (code, message) => {
    const user = userEvent.setup();
    mockDecision.isError = true;
    mockDecision.error = { response: { data: { code } } };
    renderView();
    await fillForm(user);

    expect(screen.getByRole('alert')).toHaveTextContent(message);
    await user.click(screen.getByRole('button', { name: 'com_ui_retry' }));
    expect(mockDecision.mutate).toHaveBeenCalledTimes(1);
  });
  it('submits an image-only GPU decision and removes attachments', async () => {
    const user = userEvent.setup();
    renderView();
    await user.click(screen.getByRole('radio', { name: 'com_system_one_type_noul' }));
    await user.type(screen.getByLabelText('com_system_one_instructions'), 'Is there a receipt?');
    const uri =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j0xkAAAAASUVORK5CYII=';
    const file = new File([Buffer.from(uri.split(',')[1], 'base64')], 'receipt.png', {
      type: 'image/png',
    });
    await user.upload(screen.getByLabelText('com_system_one_images'), file);
    expect(await screen.findByAltText('com_system_one_image_alt:1')).toBeInTheDocument();
    await user.selectOptions(screen.getByLabelText('com_media_device'), 'gpu');
    await user.click(screen.getByRole('button', { name: 'com_system_one_ask' }));
    expect(mockDecision.mutate).toHaveBeenCalledWith({
      state: '',
      question: { type: 'noul', instructions: 'Is there a receipt?' },
      images: [uri],
      device: 'gpu',
    });
    await user.click(screen.getByRole('button', { name: 'com_system_one_image_remove:1' }));
    expect(screen.queryByAltText('com_system_one_image_alt:1')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'com_system_one_ask' })).toBeDisabled();
  });
  it('offers Box grounding only when one image is attached', async () => {
    const user = userEvent.setup();
    renderView();
    await user.click(screen.getByRole('radio', { name: 'com_system_one_type_box' }));
    await user.type(screen.getByLabelText('com_system_one_instructions'), 'the entire receipt');
    expect(screen.getByRole('button', { name: 'com_system_one_ask' })).toBeDisabled();
    expect(screen.queryByLabelText('com_system_one_option_name:1')).not.toBeInTheDocument();
  });
});
