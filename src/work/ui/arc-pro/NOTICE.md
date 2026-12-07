# Arc Pro files

The files in this folder come from Arc Pro (https://uiarc.dev). `scripts/ui/arc-add.ts` installs them.

They are under the Arc Pro licence (https://uiarc.dev/license), not under this project's licence. This project's open-source licence does not cover them.

- The licence section "Open-source projects" allows Pro source in an open-source end product when the Pro source is only a part of it and the project is not a UI kit, a library or a template. These files serve the `tools work` dashboard, which is such an end product.
- Do not copy these files into a UI kit, a library, a template, an npm package or a registry. Never put them under `src/utils/`: that folder is the shared library package `@genesiscz/utils`. The script refuses to write a Pro file there.
- Every file here starts with a line that names the Arc Pro licence. Keep that line.
- To install or update an item: `bun scripts/ui/arc-add.ts <item>`, with `ARC_PRO_TOKEN` in the environment. Pass the token from the vault at run time (Onyx `run_command` with `env_refs`), never through a file, a commit or a log.

The free Arc files (MIT) are in `src/utils/ui/arc/`, with Arc's `LICENSE`. A Pro file imports them as `@ui/arc/...`.
