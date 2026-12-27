import { RefreshCwIcon } from "lucide-react";
import { cva, type VariantProps } from "class-variance-authority";

import { cn } from "~/lib/utils";
import { SpinningIcon } from "./spinning-icon";

// No default size: inside a Button the parent's svg rule sizes the glyph.
const refreshIconVariants = cva("", {
  variants: {
    size: {
      xs: "size-3",
      sm: "size-3.5",
      md: "size-4",
      lg: "size-5",
    },
  },
});

export function RefreshIcon({
  refreshing = false,
  className,
  size,
  ...props
}: React.ComponentPropsWithoutRef<"svg"> &
  VariantProps<typeof refreshIconVariants> & { refreshing?: boolean }) {
  const classes = cn(refreshIconVariants({ size }), className);
  return refreshing ? (
    <SpinningIcon icon={RefreshCwIcon} aria-hidden className={classes} {...props} />
  ) : (
    <RefreshCwIcon aria-hidden className={classes} {...props} />
  );
}
