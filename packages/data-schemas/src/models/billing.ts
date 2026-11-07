import { Model } from 'mongoose';
import type * as t from '~/types';
import {
  billingEventSchema,
  billingOrderSchema,
  billingSubscriptionSchema,
} from '~/schema/billing';
import { applyTenantIsolation } from '~/models/plugins/tenantIsolation';

export function createBillingOrderModel(
  mongoose: typeof import('mongoose'),
): Model<t.IBillingOrder> {
  applyTenantIsolation(billingOrderSchema);
  return (
    mongoose.models.BillingOrder ||
    mongoose.model<t.IBillingOrder>('BillingOrder', billingOrderSchema)
  );
}

export function createBillingEventModel(
  mongoose: typeof import('mongoose'),
): Model<t.IBillingEvent> {
  applyTenantIsolation(billingEventSchema);
  return (
    mongoose.models.BillingEvent ||
    mongoose.model<t.IBillingEvent>('BillingEvent', billingEventSchema)
  );
}

export function createBillingSubscriptionModel(
  mongoose: typeof import('mongoose'),
): Model<t.IBillingSubscription> {
  applyTenantIsolation(billingSubscriptionSchema);
  return (
    mongoose.models.BillingSubscription ||
    mongoose.model<t.IBillingSubscription>('BillingSubscription', billingSubscriptionSchema)
  );
}
