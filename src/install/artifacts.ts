// Every file switchboard puts OUTSIDE this repo and OUTSIDE the state/config dirs registers here,
// so "sb uninstall --purge" can remove it. Add entries; never remove one that may exist on a user's machine.
export interface Artifact { id: string; describe: string; remove(): Promise<{ removed: boolean; detail: string }> }
const registry: Artifact[] = [];
export function registerArtifact(a: Artifact): void { if (!registry.some((r) => r.id === a.id)) registry.push(a); }
export function artifacts(): Artifact[] { return [...registry]; }
