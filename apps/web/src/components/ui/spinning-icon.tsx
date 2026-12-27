import type { LucideIcon } from "lucide-react";

import { isElectron } from "~/env";
import { cn } from "~/lib/utils";
import { observeVisibleAnimation } from "~/lib/visibleAnimation";

/**
 * Electron 44's Chromium turns an <svg> on the main thread, redoing the whole page's layers at the
 * display's refresh rate, but turns an HTML box inside it on the compositor. Browsers keep the
 * plain icon: Safari misplaces composited HTML in a <foreignObject>.
 */
export function SpinningIcon({
  icon: Icon,
  className,
  ...props
}: React.ComponentPropsWithoutRef<"svg"> & { icon: LucideIcon }) {
  if (!isElectron) {
    return (
      <Icon
        ref={observeVisibleAnimation}
        className={cn("motion-safe:visible-animate-spin", className)}
        {...props}
      />
    );
  }
  return (
    <svg width={24} height={24} viewBox="0 0 24 24" className={className} {...props}>
      <foreignObject width={24} height={24}>
        <div
          ref={observeVisibleAnimation}
          className="motion-safe:visible-animate-spin"
          style={{ width: 24, height: 24 }}
        >
          {/* Inline, so a parent's rules for nested icons only size, offset and fade the outer one. */}
          <Icon style={{ width: 24, height: 24, margin: 0, opacity: 1 }} />
        </div>
      </foreignObject>
    </svg>
  );
}
