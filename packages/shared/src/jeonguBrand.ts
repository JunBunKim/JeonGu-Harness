export interface JeonGuBrandConfig {
  readonly appId: string;
  readonly devAppId: string;
  readonly baseName: string;
  readonly productName: string;
  readonly packageName: string;
  readonly artifactPrefix: string;
  readonly userDataDir: string;
  readonly devUserDataDir: string;
  readonly baseDirName: string;
  readonly homeEnvVar: string;
  readonly cliName: string;
  readonly disableAutoUpdateByDefault: boolean;
  readonly skipFirstLaunchCliPathInstall: boolean;
  /** Whether anything in the apps leads to upstream's yearly Wrapped page. */
  readonly offersWrapped: boolean;
}

export const JEONGU_BRAND: JeonGuBrandConfig = {
  appId: "com.junbunkim.jeongu",
  devAppId: "com.junbunkim.jeongu.dev",
  baseName: "JeonGu",
  productName: "JeonGu",
  packageName: "jeongu",
  artifactPrefix: "JeonGu",
  userDataDir: "jeongu",
  devUserDataDir: "jeongu-dev",
  baseDirName: ".jeongu",
  homeEnvVar: "JEONGU_HOME",
  cliName: "jeongu",
  disableAutoUpdateByDefault: true,
  skipFirstLaunchCliPathInstall: true,
  offersWrapped: false,
};

export const INHERITED_T3_ENV_KEYS = [
  "T3CODE_HOME",
  "T3CODE_THREAD_ID",
  "T3CODE_CLI_PATH",
  "T3CODE_DESKTOP_HOST_SCOPE",
] as const;

const INHERITED_T3_ENV_KEY_SET: ReadonlySet<string> = new Set(INHERITED_T3_ENV_KEYS);

export function scrubInheritedT3Env(env: Record<string, string | undefined>): void {
  for (const key of Object.keys(env)) {
    if (INHERITED_T3_ENV_KEY_SET.has(key.toUpperCase())) {
      delete env[key];
    }
  }
}
