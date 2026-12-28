import { createFileRoute, redirect } from "@tanstack/react-router";

/** The bot pages are gone; their old addresses open the home page. */
export const Route = createFileRoute("/_chat/bots/$")({
  beforeLoad: () => {
    throw redirect({ to: "/", replace: true });
  },
});
