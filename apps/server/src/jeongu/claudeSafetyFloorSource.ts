import { bundleSafetyFloor } from "./safetyFloorBundle.ts";

// apps/server/vite.config.ts replaces this module with the bundled text at pack time.
export const CLAUDE_SAFETY_FLOOR_SOURCE: string = bundleSafetyFloor(import.meta.dirname);
