import { createFileRoute } from "@tanstack/react-router";

import { ReviewDashboardPage } from "../harbor/reviewDashboard/ReviewDashboardPage";

export const Route = createFileRoute("/_chat/review-dashboard")({
  component: ReviewDashboardPage,
});
