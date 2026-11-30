import type { LocationEvidenceDetail, LocationEvidenceType } from '../../shared/types.ts';

export interface LocationEvidenceInput {
  reportedCountry: string | null;
  channelDescription: string;
  publicPageStatedLocation?: string | null;
  searchContextCountry: string | null;
  searchContextCities: string[];
  noGeoRestriction: boolean;
}

/**
 * Extracts an explicitly self-stated business/studio location from a channel description.
 * Deliberately conservative: only matches explicit self-identification phrasing
 * ("based in X", "located in X", "filmed in X", "studio in X", "headquartered in X")
 * so we NEVER claim a creator lives in a city just because a video mentions that city.
 */
export function extractStatedBusinessLocation(description: string): string | null {
  if (!description) return null;
  const pattern =
    /\b(?:based in|located in|headquartered in|studio in|recorded in|broadcasting from)\s+([A-Z][A-Za-z.\s-]{1,35}(?:,\s*[A-Z][A-Za-z.\s-]{1,25})?)/;
  const match = description.match(pattern);
  if (!match || !match[1]) return null;
  const cleaned = match[1].replace(/[.;!?\n\r].*$/, '').trim();
  return cleaned.length >= 2 ? cleaned : null;
}

/**
 * Builds an honest, structured geographical evidence record distinguishing:
 * 1. channel_reported_country — official YouTube snippet.country field
 * 2. public_business_location — explicitly stated location in channel description / public business page
 * 3. search_location_context — channel appeared in a region-scoped search (NOT proof of residence)
 * 4. unknown — no geographical evidence available
 */
export function buildLocationEvidence(input: LocationEvidenceInput): {
  evidenceType: LocationEvidenceType;
  detail: LocationEvidenceDetail;
} {
  const reportedCountry = input.reportedCountry ? input.reportedCountry.toUpperCase() : null;
  const statedBusinessLocation =
    input.publicPageStatedLocation || extractStatedBusinessLocation(input.channelDescription);
  const searchContextCountry = input.noGeoRestriction
    ? null
    : input.searchContextCountry
      ? input.searchContextCountry.toUpperCase()
      : null;
  const searchContextCities = input.noGeoRestriction ? [] : input.searchContextCities;

  if (reportedCountry && statedBusinessLocation) {
    return {
      evidenceType: 'channel_reported_country',
      detail: {
        type: 'channel_reported_country',
        reported_country: reportedCountry,
        stated_business_location: statedBusinessLocation,
        search_context_country: searchContextCountry,
        search_context_cities: searchContextCities,
        summary: `Channel reports country ${reportedCountry} and publicly states location "${statedBusinessLocation}".`,
      },
    };
  }

  if (reportedCountry) {
    return {
      evidenceType: 'channel_reported_country',
      detail: {
        type: 'channel_reported_country',
        reported_country: reportedCountry,
        stated_business_location: null,
        search_context_country: searchContextCountry,
        search_context_cities: searchContextCities,
        summary: `Channel-reported YouTube country: ${reportedCountry}. No specific city verified.`,
      },
    };
  }

  if (statedBusinessLocation) {
    return {
      evidenceType: 'public_business_location',
      detail: {
        type: 'public_business_location',
        reported_country: null,
        stated_business_location: statedBusinessLocation,
        search_context_country: searchContextCountry,
        search_context_cities: searchContextCities,
        summary: `Publicly stated business location: "${statedBusinessLocation}" (no YouTube country field set).`,
      },
    };
  }

  if (searchContextCountry || searchContextCities.length > 0) {
    const contextParts = [
      searchContextCountry ? `region ${searchContextCountry}` : null,
      searchContextCities.length > 0 ? `city keywords (${searchContextCities.join(', ')})` : null,
    ].filter(Boolean);

    return {
      evidenceType: 'search_location_context',
      detail: {
        type: 'search_location_context',
        reported_country: null,
        stated_business_location: null,
        search_context_country: searchContextCountry,
        search_context_cities: searchContextCities,
        summary: `Discovered via search context (${contextParts.join(' / ')}). Creator country/city is NOT verified on channel profile.`,
      },
    };
  }

  return {
    evidenceType: 'unknown',
    detail: {
      type: 'unknown',
      reported_country: null,
      stated_business_location: null,
      search_context_country: null,
      search_context_cities: [],
      summary: 'Unknown location — channel does not report country or state a public location.',
    },
  };
}
