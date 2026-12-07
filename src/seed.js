// Sample data so the front-end has something to render on first start.
// Dates are relative to "now", so date-range searches like "last 7 days" always find data.

const DAY = 24 * 60 * 60 * 1000;

const SAMPLE_ORDERS = [
  { customerId: "CUST-1001", daysAgo: 0.1, status: "PENDING" },
  { customerId: "CUST-1001", daysAgo: 2, status: "CONFIRMED" },
  { customerId: "CUST-1001", daysAgo: 5, status: "SHIPPED" },
  { customerId: "CUST-1001", daysAgo: 20, status: "DELIVERED" },
  { customerId: "CUST-2002", daysAgo: 1, status: "PENDING" },
  { customerId: "CUST-2002", daysAgo: 3, status: "CANCELLED" },
  { customerId: "CUST-3003", daysAgo: 40, status: "DELIVERED" },
];

export function seedOrders(store, now = new Date()) {
  for (const { customerId, daysAgo, status } of SAMPLE_ORDERS) {
    const placementDate = new Date(
      Math.floor((now.getTime() - daysAgo * DAY) / 1000) * 1000,
    );
    store.create({ customerId, placementDate, status });
  }
}
