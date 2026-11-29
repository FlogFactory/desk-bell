import { bindings, defineConfig, exports } from "cf/config";

export default defineConfig({
	worker: {
		name: "desk-bell",
		compatibilityDate: "2026-11-01",
		entrypoint: "src/worker.ts",
		assets: {
			notFoundHandling: "single-page-application",
			runWorkerFirst: [
				"/api/*",
				"/ws",
			],
		},
		env: {
			BELL: bindings.durableObject({
				worker: "desk-bell",
				exportName: "BellCounter",
			}),
		},
		exports: {
			BellCounter: exports.durableObject({
				storage: "sqlite",
			}),
		},
	},
});
