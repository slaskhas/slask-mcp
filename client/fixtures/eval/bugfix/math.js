export function average(nums) {
  if (nums.length === 0) return 0;
  return nums.reduce((sum, n) => sum + n, 0) / nums.length;
}

// BUG: clamp is swapped — n < lo returns hi, n > hi returns lo.
export function clamp(n, lo, hi) {
  if (n < lo) return hi;
  if (n > hi) return lo;
  return n;
}
