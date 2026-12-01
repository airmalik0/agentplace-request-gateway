/** The service catalog: single source of truth for ids, names, prices and the CRM mapping. */
export const SERVICES = [
  {
    id: "ac_service",
    name: "AC service & cleaning",
    price: "from AED 149 per split unit",
    duration: "45-60 min per unit",
    crm_code: "AC-MAINT",
  },
  {
    id: "ac_repair",
    name: "AC repair",
    price: "AED 99 diagnosis visit, credited to the repair if the customer goes ahead; repair quoted on site",
    duration: "1-2 h",
    crm_code: "AC-REPAIR",
  },
  {
    id: "deep_cleaning",
    name: "Deep home cleaning",
    price: "from AED 450 (studio/1BR), AED 650 (2BR), AED 850 (3BR); team of 2, supplies included",
    duration: "4-6 h",
    crm_code: "CLN-DEEP",
  },
  {
    id: "plumbing",
    name: "Plumbing repair",
    price: "AED 120 call-out incl. first 30 min of labour; parts extra",
    duration: "1-2 h",
    crm_code: "PLB-REPAIR",
  },
  {
    id: "electrical",
    name: "Electrical repair",
    price: "AED 120 call-out incl. first 30 min of labour; parts extra",
    duration: "1-2 h",
    crm_code: "ELC-REPAIR",
  },
] as const;

export type Service = (typeof SERVICES)[number];
export type ServiceId = Service["id"];

export const SERVICE_IDS: readonly ServiceId[] = SERVICES.map((s) => s.id);

export function findService(id: string): Service | undefined {
  return SERVICES.find((s) => s.id === id);
}

export function getService(id: string): Service {
  const service = findService(id);
  if (!service) throw new Error(`Unknown service id: ${id}`);
  return service;
}
