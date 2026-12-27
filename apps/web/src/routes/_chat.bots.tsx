import { Link, Outlet, createFileRoute } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";

import { JeonGuBotRouteShell } from "../components/jeongu/JeonGuBotRouteShell";
import { computersNotice } from "../components/jeongu/jeonguBotsHome.logic";
import { useBotComputers, useBotPagesOpen } from "../components/jeongu/useBotsEnabled";

/** Every bot page is a child of this route, so none can open while bots are off. */
function BotsLayout() {
  const gt = useGT();
  const m = useMessages();
  const notice = computersNotice(useBotComputers(), m);
  if (useBotPagesOpen()) return <Outlet />;
  if (notice) return <JeonGuBotRouteShell title={gt`Bots`} description={notice} />;
  return (
    <JeonGuBotRouteShell
      title={gt`Bots`}
      description={
        <T>
          Bots are off on every connected computer. Turn them on in{" "}
          <Link to="/settings/labs" hash="bots-beta" className="underline underline-offset-2">
            Settings → Labs → Bots
          </Link>
          .
        </T>
      }
    />
  );
}

export const Route = createFileRoute("/_chat/bots")({ component: BotsLayout });
