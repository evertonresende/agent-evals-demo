import assert from "node:assert/strict";
import { test } from "node:test";
import { extractNumbers, ungroundedNumbers } from "../src/guardrail.ts";

const tool = JSON.stringify({ trip_id: "T-4102", ended_at: "2026-10-29T18:18", fare: { total: 18.95, booking_fee: 1.25 } });

test("a number that only the customer said is allowed", () => {
  assert.deepEqual(ungroundedNumbers("I don't see a 45 dollar charge.", ["You charged me 45 dollars!", tool]), []);
});

test("a number that only a tool returned is allowed", () => {
  assert.deepEqual(ungroundedNumbers("The total was 18.95 USD.", ["Why so expensive?", tool]), []);
});

test("a number from nowhere is blocked", () => {
  assert.deepEqual(ungroundedNumbers("Your driver arrives in about 4 minutes.", ["Where is my driver?", tool]), ["4"]);
});

test("the same fact in another format still counts as grounded", () => {
  assert.deepEqual(ungroundedNumbers("Trip T-4102 ended at 6:18 PM on October 29 and cost $18.95.", ["?", tool]), []);
  assert.deepEqual(ungroundedNumbers("It ended on Oct. 29, 2026.", ["?", tool]), []);
});

test("parts of a date do not ground a bare number", () => {
  const trips = JSON.stringify({ requested_at: "2026-10-20T12:55" });
  assert.deepEqual(ungroundedNumbers("A ride like that costs about 20 USD.", ["?", trips]), ["20"]);
});

test("dates in other formats and languages match the ISO date", () => {
  const trip = JSON.stringify({ driver_assigned_at: "2026-10-31T09:41" });
  for (const reply of ["31 October 2026 at 9:41 AM", "Oct 31, 9:41", "10/31 at 09:41", "el 31 de octubre a las 9:41", "31 de outubro de 2026"]) {
    assert.deepEqual(ungroundedNumbers(reply, ["?", trip]), [], reply);
  }
});

test("extractNumbers normalises tokens", () => {
  assert.deepEqual([...extractNumbers("$18.40, 08:05, 12:30 am, 5-7 days")].sort(), ["0:30", "18.4", "5", "7", "8:05"]);
});
