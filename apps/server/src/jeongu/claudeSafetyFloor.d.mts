import type { WorkflowRolePolicy } from "@t3tools/provider-core/server/ProviderAdapter";

export function resolvePath(raw: string, normHome: string, cwd?: string): string;
export function isPathWithinRoot(
  a: string,
  b: string,
  home?: string,
  cwd?: string,
  ci?: boolean,
): boolean;
export function normalizeDocumentsWorkFolder(raw: unknown): string | null;
export function evaluateClaudeSafetyFloor(input: {
  readonly toolName: string;
  readonly toolInput: Record<string, unknown>;
  readonly userHome: string;
  readonly cwd?: string;
  readonly rolePolicy?: WorkflowRolePolicy | undefined;
}): { readonly reason: string } | null;
