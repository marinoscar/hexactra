// Whether the owner's phone is switched on (epic E64, #1503): the one place the console asks it. The task form shows its Phone calls section,
// and offers the "Number to call" parameter type, only while it is.
//
// The owner's Phone switch does not exist yet: E64.15 (#1518) adds the setting and must wire it here (read the owner's phone settings and
// return their switch). Until then this answers false, so the console shows nothing about calls; the API still accepts and stores a task's
// phone fields (E64.16, #1519), and an edit in the form keeps them unchanged.
export function usePhoneEnabled(): boolean {
  return false;
}
