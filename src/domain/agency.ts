/** Facts about the fictional collections agency, shared by the backend, the agent config and the demo page. */
export const AGENCY = {
  legalName: "Vela Recovery",
  /** Neutral name used before right-party verification: it must not reveal that the call is about a debt. */
  neutralName: "Vela",
  timeZone: "America/New_York",
  /** 555-01xx numbers are reserved for fictional use. */
  callbackNumber: "1-800-555-0199",
  callbackHours: "Monday to Friday, 8 AM to 8 PM Eastern",
} as const;
