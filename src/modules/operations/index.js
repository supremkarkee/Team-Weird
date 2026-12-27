// Operations' public entry point. Booking/payment changes stay in their owning modules.
// W-28 remains the garage-admin staff home; W-29 uses /schedule.
export { createDashboardRouter, createDayScheduleRouter } from './routes.js';

// T-68.4 / W-37: administrator manual settlement.
export { createManualSettlementRouter } from './manual-settlement-routes.js';

export { createCancellationRouter } from './cancellation-routes.js';
// T-58.3 / W-32: Administrator reassignment and rescheduling.
export { createReassignmentRouter } from './reassignment-routes.js';
export { createBookingSearchRouter } from './booking-search-routes.js';

// T-67.4 / W-38: Administrator goodwill refunds.
export { createGoodwillRouter } from './goodwill-routes.js';
