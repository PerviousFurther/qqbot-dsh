import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { boot, loadOptionalPatches } from '@deepseek-ai/dsh-app-boot';
import { provideCmdline } from '@deepseek-ai/dsh-cmdline';
import type { Context } from '@deepseek-ai/cordis';

const require = createRequire(import.meta.url);

/** Resolve a bundle's cordis.patch.yml path from node_modules. */
function bundlePatchPath(pkg: string): string {
  return require.resolve(`${pkg}/cordis.patch.yml`);
}

/**
 * Boot an embedded DeepSeek Harness tree in this process.
 *
 * The tree is composed exactly like the shipped `dsh` launcher does it:
 * empty root config + bundle patch layers (base, headless) + overlay patches.
 * Patch lists are parsed with the include schema so `!!js` expression nodes
 * survive and the Loader evaluates them against the live ctx at mount time.
 * Unlike the CLI, we never request process exit — the qqbot-host plugin keeps
 * agents (and the gateway connection) alive for the process lifetime.
 */
export async function bootBot(): Promise<{ ctx: Context }> {
  const patches = [
    ...(loadOptionalPatches('qqbot', bundlePatchPath('@deepseek-ai/dsh-base')) ?? []),
    ...(loadOptionalPatches('qqbot', bundlePatchPath('@deepseek-ai/dsh-headless')) ?? []),
    ...(loadOptionalPatches('qqbot', fileURLToPath(new URL('../config/qqbot.patch.yml', import.meta.url))) ?? []),
  ];

  const rootConfig = fileURLToPath(new URL('../config/cordis.root.yml', import.meta.url));
  // bareModuleBaseUrl must be a file:// URL (it is passed straight to the
  // Node internal loader as the resolution parent), not a filesystem path.
  const projectRootUrl = new URL('../', import.meta.url).href;

  const ctx = await boot(
    'qqbot',
    rootConfig,
    patches as never,
    (hostCtx) => {
      // Embedding host with no command line: an empty arg list is the honest
      // value (the headless runner that would consume it is disabled).
      provideCmdline(hostCtx, {
        args: [],
        exit: (code) => {
          console.warn(`[boot] appExit requested with code ${code} (ignored; headless runner is disabled)`);
        },
      });
    },
    projectRootUrl,
  );

  return { ctx };
}
