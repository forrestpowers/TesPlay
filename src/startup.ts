import { connectStartupRequests } from './api';
import { createStartupRequests, type EarlyRequests } from './startup-requests';

/** The answers index.html asked for while this code was loading, and the memory of what to ask next time. */
export const startupRequests = createStartupRequests({
  early: (window as Window & { __tesplayEarly?: EarlyRequests }).__tesplayEarly,
  storage: () => localStorage,
});
connectStartupRequests(startupRequests);
