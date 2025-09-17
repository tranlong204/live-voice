/**
 * Copyright 2024 Google LLC
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */
import { useEffect, useRef, useState, memo } from "react";
import vegaEmbed from "vega-embed";
import { useLiveAPIContext } from "../../contexts/LiveAPIContext";
import {
  FunctionDeclaration,
  LiveServerToolCall,
  Modality,
  Type,
} from "@google/genai";

const declaration: FunctionDeclaration = {
  name: "render_altair",
  description: "Displays an altair graph in json format.",
  parameters: {
    type: Type.OBJECT,
    properties: {
      json_graph: {
        type: Type.STRING,
        description:
          "JSON STRING representation of the graph to render. Must be a string, not a json object",
      },
    },
    required: ["json_graph"],
  },
};

const getAvailabilityDeclaration: FunctionDeclaration = {
  name: "get_availability",
  description: "Returns all available consultation times from the doctors CSV.",
  parameters: {
    type: Type.OBJECT,
    properties: {},
  },
};

const bookConsultationDeclaration: FunctionDeclaration = {
  name: "book_consultation",
  description:
    "Books a consultation by doctor and time; marks the timeslot unavailable in the dataset.",
  parameters: {
    type: Type.OBJECT,
    properties: {
      practitioner: { type: Type.STRING, description: "Doctor name, e.g. Dr. Smith" },
      time: { type: Type.STRING, description: "Time, e.g. 2025-09-19 10:00" },
    },
    required: ["practitioner", "time"],
  },
};

const OVERRIDE_KEY = "doctor_csv_overrides";

type CsvRow = { practitioner: string; time: string; available: "yes" | "no" };

type OverridesMap = Record<string, "yes" | "no">; // key: `${practitioner}|${time}`

type AvailableRow = { practitioner: string; time: string; available: true };

function k(practitioner: string, time: string): string {
  return `${practitioner.trim()}|${time.trim()}`;
}

async function loadCsv(): Promise<CsvRow[]> {
  const res = await fetch("/doctors.csv", { cache: "no-store" });
  if (!res.ok) throw new Error(`Failed to load doctors.csv: ${res.status}`);
  const text = await res.text();
  const lines = text.trim().split(/\r?\n/);
  lines.shift();
  return lines
    .map((l) => l.split(","))
    .filter((p) => p.length >= 3)
    .map((p) => ({
      practitioner: p[0].trim(),
      time: p[1].trim(),
      available: p[2].trim().toLowerCase() === "yes" ? "yes" : "no",
    }));
}

function readOverrides(): OverridesMap {
  try {
    const raw = localStorage.getItem(OVERRIDE_KEY);
    return raw ? (JSON.parse(raw) as OverridesMap) : {};
  } catch {
    return {};
  }
}

function writeOverrides(overrides: OverridesMap): void {
  localStorage.setItem(OVERRIDE_KEY, JSON.stringify(overrides));
}

function applyOverrides(rows: CsvRow[], overrides: OverridesMap): CsvRow[] {
  return rows.map((r) => {
    const key = k(r.practitioner, r.time);
    const ov = overrides[key];
    return ov ? { ...r, available: ov } : r;
  });
}

function toAvailableData(rows: CsvRow[]): AvailableRow[] {
  return rows
    .filter((r) => r.available === "yes")
    .map((r) => ({ practitioner: r.practitioner, time: r.time, available: true }));
}

function AltairComponent() {
  const [jsonString, setJSONString] = useState<string>("");
  const [availability, setAvailability] = useState<AvailableRow[]>([]);
  const { client, setConfig, setModel } = useLiveAPIContext();

  useEffect(() => {
    setModel("models/gemini-2.0-flash-exp");
    setConfig({
      responseModalities: [Modality.AUDIO],
      speechConfig: {
        voiceConfig: { prebuiltVoiceConfig: { voiceName: "Aoede" } },
      },
      systemInstruction: {
        parts: [
          {
            text: 'You are a helpful assistant that helps users book 30-minute consultations. You can also help users cancel or reschedule their bookings.',
          },
        ],
      },
      tools: [
        { googleSearch: {} },
        { functionDeclarations: [declaration, getAvailabilityDeclaration, bookConsultationDeclaration] },
      ],
    });
  }, [setConfig, setModel]);

  useEffect(() => {
    const onToolCall = async (toolCall: LiveServerToolCall) => {
      if (!toolCall.functionCalls) {
        return;
      }
      const render = toolCall.functionCalls.find(
        (fc) => fc.name === declaration.name
      );
      if (render) {
        const str = (render.args as any).json_graph;
        setJSONString(str);
      }

      const getAvail = toolCall.functionCalls.find(
        (fc) => fc.name === getAvailabilityDeclaration.name
      );
      if (getAvail) {
        try {
          const [rows, overrides] = [await loadCsv(), readOverrides()];
          const merged = applyOverrides(rows, overrides);
          const available = toAvailableData(merged);
          setAvailability(available);

          setTimeout(() =>
            client.sendToolResponse({
              functionResponses: [
                {
                  response: { output: { success: true, data: available } },
                  id: getAvail.id,
                  name: getAvail.name,
                },
              ],
            }), 200);
        } catch (e) {
          setTimeout(() =>
            client.sendToolResponse({
              functionResponses: [
                {
                  response: { output: { success: false, error: String(e) } },
                  id: getAvail.id,
                  name: getAvail.name,
                },
              ],
            }), 200);
        }
      }

      const book = toolCall.functionCalls.find(
        (fc) => fc.name === bookConsultationDeclaration.name
      );
      if (book) {
        try {
          const args = (book.args as any) || {};
          const practitioner = String(args.practitioner || "").trim();
          const time = String(args.time || "").trim();
          if (!practitioner || !time) {
            throw new Error("Missing practitioner or time");
          }
          const [rows, overrides] = [await loadCsv(), readOverrides()];
          const merged = applyOverrides(rows, overrides);
          const idx = merged.findIndex(
            (r) => r.practitioner.toLowerCase() === practitioner.toLowerCase() && r.time === time
          );
          if (idx === -1) {
            throw new Error("No matching timeslot found");
          }
          if (merged[idx].available === "no") {
            throw new Error("Timeslot is already booked");
          }
          const map = { ...overrides } as OverridesMap;
          map[k(merged[idx].practitioner, merged[idx].time)] = "no";
          writeOverrides(map);

          // refresh availability table after booking
          const refreshed = toAvailableData(applyOverrides(merged, map));
          setAvailability(refreshed);

          setTimeout(() =>
            client.sendToolResponse({
              functionResponses: [
                {
                  response: {
                    output: {
                      success: true,
                      data: { practitioner: merged[idx].practitioner, time: merged[idx].time, available: false },
                    },
                  },
                  id: book.id,
                  name: book.name,
                },
              ],
            }), 200);
        } catch (e) {
          setTimeout(() =>
            client.sendToolResponse({
              functionResponses: [
                {
                  response: { output: { success: false, error: String(e) } },
                  id: book.id,
                  name: book.name,
                },
              ],
            }), 200);
        }
      }

      if (toolCall.functionCalls.length) {
        setTimeout(
          () =>
            client.sendToolResponse({
              functionResponses: toolCall.functionCalls?.map((fc) => ({
                response: { output: { success: true } },
                id: fc.id,
                name: fc.name,
              })),
            }),
          200
        );
      }
    };
    client.on("toolcall", onToolCall);
    return () => {
      client.off("toolcall", onToolCall);
    };
  }, [client]);

  const embedRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (embedRef.current && jsonString) {
      console.log("jsonString", jsonString);
      vegaEmbed(embedRef.current, JSON.parse(jsonString));
    }
  }, [embedRef, jsonString]);
  return (
    <div>
      <div className="vega-embed" ref={embedRef} />
      {availability.length > 0 && (
        <div style={{ marginTop: 16 }}>
          <table style={{ width: "100%", borderCollapse: "collapse" }}>
            <thead>
              <tr>
                <th style={{ textAlign: "left", borderBottom: "1px solid #e0e0e0", padding: "8px" }}>Practitioner</th>
                <th style={{ textAlign: "left", borderBottom: "1px solid #e0e0e0", padding: "8px" }}>Time</th>
                <th style={{ textAlign: "left", borderBottom: "1px solid #e0e0e0", padding: "8px" }}>Available</th>
              </tr>
            </thead>
            <tbody>
              {availability.map((row) => (
                <tr key={`${row.practitioner}-${row.time}`}>
                  <td style={{ padding: "8px", borderBottom: "1px solid #f0f0f0" }}>{row.practitioner}</td>
                  <td style={{ padding: "8px", borderBottom: "1px solid #f0f0f0" }}>{row.time}</td>
                  <td style={{ padding: "8px", borderBottom: "1px solid #f0f0f0" }}>yes</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

export const Altair = memo(AltairComponent);
