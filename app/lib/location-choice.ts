export interface LocationChoice {
  value: string;
  label: string;
}

/** The Settings location drafts hold an id the store actually has, or nothing.
 *
 *  Anything else a select hands back normalizes to "" here. That matters
 *  because the "Select location" placeholder carries `value=""` but a select is
 *  free to report its LABEL instead, and a draft holding "Select location" is
 *  truthy — so a merchant who picked both locations and then set one back to
 *  the placeholder still had an enabled Link button, and the server answered
 *  "Unknown Square location" for a row that showed nothing chosen.
 *
 *  Membership also covers the slower version of the same problem: a location
 *  that was linked once and has since left the Square account, or a stale tab
 *  holding an option list the store no longer has. */
export function knownLocationValue(
  locations: ReadonlyArray<LocationChoice>,
  selected: string,
): string {
  return locations.some((location) => location.value === selected)
    ? selected
    : "";
}
