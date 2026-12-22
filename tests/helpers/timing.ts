/** Wall-clock limits in tests are for this machine; shared CI runners are slower, so they get headroom. */
export const SLOW = process.env.CI ? 5 : 1;
