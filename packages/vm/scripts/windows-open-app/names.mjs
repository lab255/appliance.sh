/**
 * What one build calls its own, so that it never meets what a person has, or
 * another run. Each build has another `id`, and is for one run.
 */
export function namesOf(id) {
  if (!/^[0-9a-f]{8}$/.test(id)) throw new Error(`This is no id of a build: ${id}`);
  const vm = `ci-apps-${id}`;
  return {
    vm,
    distro: `appliance-vm-${vm}`,
    // In the Credential Manager. As profiles, the helper can delete them, too.
    service: `sh.appliance.${vm}`,
    profiles: [`ci-key-${id}`, `ci-anchor-${id}`],
  };
}
