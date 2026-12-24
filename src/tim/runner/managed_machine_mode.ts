// Whether this process runs on a machine that the server created (`runner.managed`). Such a machine
// is destroyed later, so tim keeps results that it could not send. See `docs/runner.md`.

let managed = false;

export function setManagedMachineMode(value: boolean): void {
  managed = value;
}

export function isManagedMachineMode(): boolean {
  return managed;
}
