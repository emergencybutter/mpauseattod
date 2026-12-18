import {
  EventBus,
  FacilityLoader,
  FacilityRepository,
  FacilitySearchType,
  FacilityType,
  ICAO,
} from "@microsoft/msfs-sdk";
import { Waypoint } from "./types";

const EARTH_RADIUS_NM = 3440.065;
const FT_PER_M = 3.28084;

/** Great-circle distance in nautical miles between two lat/lon points (degrees). */
export function distanceNm(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number
): number {
  const p1 = (lat1 * Math.PI) / 180;
  const p2 = (lat2 * Math.PI) / 180;
  const dp = p2 - p1;
  const dl = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  return 2 * EARTH_RADIUS_NM * Math.asin(Math.min(1, Math.sqrt(a)));
}

export function currentAircraftPos(): { lat: number; lon: number } {
  const lat = SimVar.GetSimVarValue("A:PLANE LATITUDE", "degrees") || 0;
  const lon = SimVar.GetSimVarValue("A:PLANE LONGITUDE", "degrees") || 0;
  return { lat, lon };
}

function facilityKindLabel(type: FacilityType): string {
  switch (type) {
    case FacilityType.Airport:
      return "airport";
    case FacilityType.VOR:
      return "VOR";
    case FacilityType.NDB:
      return "NDB";
    case FacilityType.Intersection:
      return "fix";
    case FacilityType.USR:
      return "user";
    default:
      return "waypoint";
  }
}

export class NavService {
  private readonly loader: FacilityLoader;

  constructor(bus: EventBus) {
    this.loader = new FacilityLoader(FacilityRepository.getRepository(bus));
  }

  /**
   * Looks up the closest airport, VOR, NDB, or fix matching `rawIdent` exactly.
   */
  public async findWaypoint(
    rawIdent: string,
    nearLat: number,
    nearLon: number
  ): Promise<Waypoint | null> {
    const ident = rawIdent.trim().toUpperCase();
    if (!ident) {
      return null;
    }

    try {
      const icaos = await this.loader.searchByIdent(
        FacilitySearchType.AllExceptVisual,
        ident,
        30
      );

      // Keep exact ident matches.
      const exact = icaos.filter(
        (icao) => ICAO.getIdent(icao).toUpperCase() === ident
      );
      if (exact.length === 0) {
        return null;
      }

      let best: Waypoint | null = null;
      let bestDist = Infinity;

      for (const icao of exact) {
        const type = ICAO.getFacilityType(icao);
        try {
          const fac: any = await this.loader.getFacility(type, icao);
          if (!fac || typeof fac.lat !== "number" || typeof fac.lon !== "number") {
            continue;
          }
          const d = distanceNm(nearLat, nearLon, fac.lat, fac.lon);
          if (d < bestDist) {
            bestDist = d;
            let elevationFt: number | null = null;
            if (typeof fac.altitude === "number" && Number.isFinite(fac.altitude)) {
              const ft = fac.altitude * FT_PER_M;
              if (ft >= -1500 && ft <= 15000) {
                elevationFt = ft;
              }
            }
            best = {
              id: ident,
              kind: facilityKindLabel(type),
              lat: fac.lat,
              lon: fac.lon,
              elevation_ft: elevationFt,
            };
          }
        } catch {
          // Ignore individual facility lookup failures.
        }
      }

      return best;
    } catch {
      return null;
    }
  }

  /**
   * Attempts to determine the active flight plan destination airport from MSFS.
   * Tries `Coherent.call("GET_FLIGHTPLAN")` first, then falls back to GPS SimVars.
   */
  public async findFlightPlanArrival(
    nearLat: number,
    nearLon: number
  ): Promise<Waypoint | null> {
    // 1. Try MSFS Coherent flight plan query.
    try {
      const coherent = (window as any).Coherent;
      if (coherent && typeof coherent.call === "function") {
        const fp = await coherent.call("GET_FLIGHTPLAN");
        const destIcao: string | undefined =
          fp?.destination?.icao ||
          fp?.waypoints?.[fp?.waypoints?.length - 1]?.icao;
        if (destIcao && typeof destIcao === "string") {
          const ident = ICAO.isFacility(destIcao)
            ? ICAO.getIdent(destIcao)
            : destIcao.trim().toUpperCase();
          if (ident) {
            const wpt = await this.findWaypoint(ident, nearLat, nearLon);
            if (wpt) {
              return wpt;
            }
          }
        }
      }
    } catch {
      // Fall through to SimVar fallback.
    }

    // 2. Fallback: GPS approach airport or next waypoint SimVars.
    try {
      const approachAirport = SimVar.GetSimVarValue(
        "A:GPS APPROACH AIRPORT ID",
        "string"
      );
      if (typeof approachAirport === "string" && approachAirport.trim().length >= 3) {
        const wpt = await this.findWaypoint(approachAirport, nearLat, nearLon);
        if (wpt) {
          return wpt;
        }
      }
    } catch {
      // Ignore.
    }

    return null;
  }
}
