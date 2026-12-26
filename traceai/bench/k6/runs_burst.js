import exec from 'k6/execution';
export { teardown } from './shared.js';
import { loadOptions, setupWorkflow, submit } from './shared.js';

export const options = loadOptions(false);

export function setup() {
  return setupWorkflow(false);
}

export default function (data) {
  submit(data, exec.scenario.iterationInTest);
}
