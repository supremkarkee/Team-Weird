import { z } from 'zod';

// US-ACC-03: the account service supplies the customer UUID from its trusted session.
export const customerIdSchema = z.string().uuid();
