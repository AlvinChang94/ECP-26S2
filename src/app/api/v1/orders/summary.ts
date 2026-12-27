import type { OrderOverview } from "@/services/orderDashboard";

export function orderSummary({ order, state, result }: OrderOverview) {
  return {
    orderNo: order.orderNo, customer: order.customerName, poNumber: order.poNumber,
    promisedShipDate: order.promisedShipDate, paid: state.payment === "paid", paymentStatus: state.payment,
    status: result.status, owner: result.owner, nextAction: result.nextAction, shipRisk: result.shipRisk,
  };
}
