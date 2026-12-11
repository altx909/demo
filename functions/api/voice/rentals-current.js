/**
 * POST /api/voice/rentals-current
 *
 * Zero-parameter MVP fallback for the GHL Voice AI Custom Action: returns
 * ALL currently available Sanity rentals as one plain-text block the AI can
 * read from during a live call, instead of relying on GHL to correctly pass
 * search parameters (see /api/voice/rentals, which needs those and has
 * proven unreliable coming from GHL's Custom Action). No request body is
 * required or read.
 *
 * Same Sanity query/fields as /api/voice/rentals and /api/rentals — just a
 * different, LLM-friendly response shape. Always live: queries Sanity fresh
 * on every request (normal Cloudflare/Sanity caching still applies).
 *
 * ponytail: small deliberate duplication of the fetch/normalize logic from
 * rentals.js rather than refactoring that file's internals to share code —
 * keeps the already-working parameterized endpoint untouched while this
 * ships fast. Fine at this size; consolidate if a third variant shows up.
 */

const SANITY_API_VERSION = 'v2024-01-01';

const RENTAL_FIELDS = `
  _id,
  "slug": slug.current,
  title,
  unitNumber,
  streetAddress,
  viewingAddress,
  neighbourhood,
  neighbourhoodCustom,
  propertyType,
  bedrooms,
  bathrooms,
  sqft,
  monthlyRent,
  securityDeposit,
  petDeposit,
  leaseLengthOptions,
  shortDescription,
  "fullDescriptionText": pt::text(fullDescription),
  highlights,
  inSuiteAmenities,
  buildingAmenities,
  utilitiesIncluded,
  utilitiesTenantPaid,
  pets,
  petsNote,
  parking,
  parkingStalls,
  laundry,
  furnished,
  airConditioning,
  smokingAllowed,
  promotions,
  availableDate,
  status
`;
// viewingAddress is internal: only used to compute Booking ready, never output.

export async function onRequestPost({ env }) {
  if (!env.SANITY_PROJECT_ID || !env.SANITY_DATASET) {
    return json({ success: false, available_count: 0, available_rentals: '' }, 500);
  }

  let listings;
  try {
    listings = await fetchListings(env);
  } catch (err) {
    console.error('voice/rentals-current fetch error:', err);
    return json({ success: false, available_count: 0, available_rentals: '' }, 500);
  }

  return json({
    success: true,
    available_count: listings.length,
    available_rentals: formatForVoice(listings)
  });
}

// ponytail: deterministic house-number check, no LLM involved — mirrors
// schemas/rental.ts's looksLikeExactAddress(). Keep both in sync.
// (was missing from this file — formatForVoice() called it as if it
// were defined below, which would throw ReferenceError at runtime.)
// Voice-only tightening: a house number of 0 ("0 Klassen Crescent") is a
// placeholder, and slug-style text ("245 Ashworth-Crescent-Stonebridge-
// townhouse") isn't a postal address — neither is safe to book a viewing at.
// ponytail: website endpoints keep the looser check; align them if Krishna
// wants the site's booking buttons to follow the same rule.
function isSpecificAddress(value) {
  if (!value) return false;
  const v = String(value).trim();
  if (!/(^|\s|—)[1-9]\d*[A-Za-z]?\s+\S/.test(v)) return false;
  return !/\w-\w+-\w+-\w/.test(v);
}

async function fetchListings(env) {
  const query = `*[_type == "rental" && status == "available"] | order(bedrooms asc, monthlyRent asc) { ${RENTAL_FIELDS} }`;
  const url = `https://${env.SANITY_PROJECT_ID}.api.sanity.io/${SANITY_API_VERSION}/data/query/${env.SANITY_DATASET}?query=${encodeURIComponent(query)}&perspective=published`;
  const headers = {};
  if (env.SANITY_API_TOKEN) headers['Authorization'] = `Bearer ${env.SANITY_API_TOKEN}`;

  const res = await fetch(url, { headers });
  if (!res.ok) {
    const text = await res.text();
    console.error('Sanity error:', res.status, text);
    throw new Error(`Sanity fetch failed (${res.status})`);
  }
  const data = await res.json();
  return data.result || [];
}

// Prospect-safe only — internalNotes is never in RENTAL_FIELDS, so it can't
// leak here regardless of downstream changes.
function formatForVoice(listings) {
  if (listings.length === 0) return 'No rentals are currently available.';
  const today = new Date().toISOString().slice(0, 10);

  const blocks = listings.map((r, i) => {
    const parts = [r.unitNumber, r.streetAddress].filter(Boolean);
    const address = parts.join(' — ') || 'Address on request';
    const neighbourhood = (r.neighbourhood === 'Custom' && r.neighbourhoodCustom)
      ? r.neighbourhoodCustom
      : (r.neighbourhood || 'Not specified');
    // deterministic (non-LLM) booking gate — see VIEWING BOOKING in the prompt.
    const bookingReady = isSpecificAddress(r.viewingAddress) || isSpecificAddress(r.streetAddress);
    const available = !r.availableDate || r.availableDate <= today ? 'Now' : r.availableDate;
    const description = clip(r.fullDescriptionText || r.shortDescription, 450);

    const lines = [
      `PROPERTY ${i + 1}:`,
      `ID: ${r._id}`,
      `Address: ${address}`,
      `Neighbourhood: ${neighbourhood}`,
      `Type: ${r.propertyType || 'Not specified'}${r.furnished ? ' (furnished)' : ''}`,
      `Rent: $${r.monthlyRent || 0}/month`,
      `Bedrooms: ${r.bedrooms ?? 'N/A'}`,
      `Bathrooms: ${r.bathrooms ?? 'N/A'}`,
      r.sqft ? `Size: ${r.sqft} sq ft` : null,
      `Available: ${available}`,
      `Pets: ${petsText(r.pets, r.petsNote)}`,
      r.petDeposit ? `Pet deposit: $${r.petDeposit}` : null,
      r.securityDeposit ? `Security deposit: $${r.securityDeposit}` : null,
      list('Lease', r.leaseLengthOptions),
      list('Utilities included', r.utilitiesIncluded),
      list('Tenant pays', r.utilitiesTenantPaid),
      r.parking ? `Parking: ${r.parking}${r.parkingStalls ? ` (${r.parkingStalls} stall${r.parkingStalls > 1 ? 's' : ''})` : ''}` : null,
      r.laundry ? `Laundry: ${r.laundry}` : null,
      r.airConditioning ? 'Air conditioning: Yes' : null,
      r.smokingAllowed === false ? 'Smoking: Not allowed' : null,
      list('Highlights', r.highlights),
      list('In-suite', r.inSuiteAmenities),
      list('Building', r.buildingAmenities),
      list('Promotion', (r.promotions || []).map((p) => p.headline)),
      `Booking ready: ${bookingReady ? 'YES' : 'NO'}`,
      `Listing URL: https://meetkrishna.com/rent/property/${r.slug}/`,
      `Description: ${description || 'N/A'}`
    ];
    return lines.filter(Boolean).join('\n');
  });

  return 'CURRENT AVAILABLE RENTALS (sorted by bedrooms, then rent):\n\n' + blocks.join('\n\n');
}

function list(label, arr) {
  const items = (arr || []).filter(Boolean);
  return items.length ? `${label}: ${items.join(', ')}` : null;
}

function clip(text, max) {
  const t = String(text || '').replace(/\s+/g, ' ').trim();
  return t.length > max ? t.slice(0, max).replace(/\s+\S*$/, '') + '…' : t;
}

function petsText(pets, note) {
  const base = pets === 'all' ? 'All pets allowed'
    : pets === 'cats' ? 'Cats allowed, no dogs'
    : pets === 'small-dogs' ? 'Small dogs allowed'
    : 'No pets';
  return note ? `${base} (${note})` : base;
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' }
  });
}
