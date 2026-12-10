// CSS module imports of the Arc components that scripts/ui/arc-add.ts installs: each class name maps to its built name.
declare module "*.module.css" {
    const classes: Readonly<Record<string, string>>;
    export default classes;
}
