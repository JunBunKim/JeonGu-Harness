// oxlint-disable t3code/no-untranslated-copy -- JeonGu-owned bots copy defers gt-react translations until post-release
import { Link, Outlet, createFileRoute } from "@tanstack/react-router";

import { JeonGuBotRouteShell } from "../components/jeongu/JeonGuBotRouteShell";
import { computersNotice } from "../components/jeongu/jeonguBotsHome.logic";
import { useBotComputers, useBotPagesOpen } from "../components/jeongu/useBotsEnabled";

/** Every bot page is a child of this route, so none can open while bots are off. */
function BotsLayout() {
  const notice = computersNotice(useBotComputers());
  if (useBotPagesOpen()) return <Outlet />;
  if (notice) return <JeonGuBotRouteShell title="Bots" description={notice} />;
  return (
    <JeonGuBotRouteShell
      title="Bots"
      description={
        <>
          Bots are off on every connected computer. Turn them on in{" "}
          <Link to="/settings/labs" hash="bots-beta" className="underline underline-offset-2">
            Settings → Labs → Bots
          </Link>
          .
        </>
      }
    />
  );
}

export const Route = createFileRoute("/_chat/bots")({ component: BotsLayout });
