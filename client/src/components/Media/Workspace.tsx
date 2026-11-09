import type { ReactNode } from 'react';
import OpenSidebar from '~/components/Chat/Menus/OpenSidebar';
import useDrawerViewport from '~/hooks/Nav/useDrawerViewport';

export default function Workspace({
  title,
  description,
  children,
}: {
  title: string;
  description: string;
  children: ReactNode;
}) {
  const isSmallScreen = useDrawerViewport();
  return (
    <div className="bg-surface-primary-alt text-text-primary flex h-full w-full min-w-0 flex-col">
      <header className="border-border-light flex min-h-14 shrink-0 items-center gap-3 border-b px-4 py-3 sm:px-6">
        {isSmallScreen && <OpenSidebar />}
        <h1 className="min-w-0 text-base font-semibold">{title}</h1>
      </header>
      <main className="min-h-0 flex-1 overflow-y-auto p-4 sm:p-6">
        <div className="mx-auto flex w-full max-w-6xl flex-col gap-6">
          <p className="text-text-secondary max-w-3xl text-sm leading-relaxed">{description}</p>
          {children}
        </div>
      </main>
    </div>
  );
}
