const esbuild = require('esbuild');

const production = process.argv.includes('--production');
const watch = process.argv.includes('--watch');

/**
 * ssh2 attempts to load optional native bindings (`cpu-features` and
 * `./crypto/build/Release/sshcrypto.node`) inside try/catch blocks, falling
 * back cleanly to Node's built-in OpenSSL-backed `crypto` module.
 * Stubbing these optional native modules avoids bundling warnings and ensures
 * the .vsix works identically across OSes/architectures with zero native ABI issues.
 */
const ssh2OptionalNativePlugin = {
  name: 'ssh2-optional-native',
  setup(build) {
    build.onResolve({ filter: /^cpu-features$|\.node$/ }, (args) => ({
      path: args.path,
      namespace: 'ssh2-optional-native',
    }));

    build.onLoad({ filter: /.*/, namespace: 'ssh2-optional-native' }, (args) => ({
      contents: `const err = new Error("Optional native addon '${args.path}' is disabled in bundled build"); err.code = "MODULE_NOT_FOUND"; throw err;`,
      loader: 'js',
    }));
  },
};

async function main() {
  const ctx = await esbuild.context({
    entryPoints: ['src/extension.ts'],
    bundle: true,
    format: 'cjs',
    minify: production,
    sourcemap: !production,
    sourcesContent: false,
    platform: 'node',
    target: 'node18',
    outfile: 'dist/extension.js',
    external: ['vscode'],
    plugins: [ssh2OptionalNativePlugin],
    logLevel: 'info',
  });

  if (watch) {
    await ctx.watch();
  } else {
    await ctx.rebuild();
    await ctx.dispose();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
