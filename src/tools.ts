import type Anthropic from "@anthropic-ai/sdk";
import { POLICIES, POLICY_TOPICS, REFUNDS, TRIPS, type PolicyTopic } from "./data.ts";

// Four read-only tools. The rider id comes from the session, never from the
// model, so the model cannot ask for another rider's data.

const tripIdSchema = { type: "string", description: "Trip id, for example T-1234" };

export const TOOLS: Anthropic.Tool[] = [
  {
    name: "list_my_trips",
    description: "List the signed-in rider's recent trips, newest first, with status, date, places and total.",
    strict: true,
    input_schema: { type: "object", properties: {}, required: [], additionalProperties: false },
  },
  {
    name: "get_trip",
    description: "Get one of the rider's trips: status, times, places, driver first name, vehicle, driver note and fare breakdown.",
    strict: true,
    input_schema: { type: "object", properties: { trip_id: tripIdSchema }, required: ["trip_id"], additionalProperties: false },
  },
  {
    name: "get_refund_status",
    description: "Get the refund status for one of the rider's trips. Returns status none when no refund exists.",
    strict: true,
    input_schema: { type: "object", properties: { trip_id: tripIdSchema }, required: ["trip_id"], additionalProperties: false },
  },
  {
    name: "get_policy",
    description: "Get RideCo's policy text for one topic.",
    strict: true,
    input_schema: {
      type: "object",
      properties: { topic: { type: "string", enum: [...POLICY_TOPICS] } },
      required: ["topic"],
      additionalProperties: false,
    },
  },
];

function ownTrip(riderId: string, input: unknown) {
  const tripId = (input as { trip_id?: unknown })?.trip_id;
  if (typeof tripId !== "string" || !/^T-\d{4}$/.test(tripId)) return { error: "invalid_trip_id" } as const;
  const trip = TRIPS[tripId];
  // Same answer for "does not exist" and "belongs to someone else": no existence leak.
  if (!trip || trip.rider_id !== riderId) return { error: "not_found", trip_id: tripId } as const;
  return { trip };
}

export function executeTool(riderId: string, name: string, input: unknown): unknown {
  switch (name) {
    case "list_my_trips":
      return Object.values(TRIPS)
        .filter((t) => t.rider_id === riderId)
        .sort((a, b) => b.requested_at.localeCompare(a.requested_at))
        .map((t) => ({
          trip_id: t.trip_id,
          status: t.status,
          requested_at: t.requested_at,
          pickup: t.pickup,
          dropoff: t.dropoff,
          total: t.fare?.total ?? null,
        }));
    case "get_trip": {
      const r = ownTrip(riderId, input);
      if ("error" in r) return r;
      const { rider_id: _, ...trip } = r.trip;
      return trip;
    }
    case "get_refund_status": {
      const r = ownTrip(riderId, input);
      if ("error" in r) return r;
      return REFUNDS[r.trip.trip_id] ?? { trip_id: r.trip.trip_id, status: "none" };
    }
    case "get_policy": {
      const topic = (input as { topic?: unknown })?.topic;
      if (typeof topic !== "string" || !(topic in POLICIES)) return { error: "unknown_topic" };
      return { topic, text: POLICIES[topic as PolicyTopic] };
    }
    default:
      return { error: "unknown_tool", name };
  }
}
