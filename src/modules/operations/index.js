// Operations' public entry point. Booking/payment changes stay in their owning modules.
// W-28 remains the garage-admin staff home; W-29 uses /schedule.
export { createDashboardRouter, createDayScheduleRouter } from './routes.js';

export { createCancellationRouter } from './cancellation-routes.js';
