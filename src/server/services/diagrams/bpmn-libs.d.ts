/**
 * Ambient declarations for the BPMN libraries (card D5). Neither ships types
 * through its package `exports` map as of bpmn-moddle 10.4.0 (types live on
 * the `./types` subpath only) and bpmn-auto-layout 1.3.0 (no types at all),
 * so the surface this server actually uses is declared here. The shapes match
 * the measured runtime behaviour (parse result keys, warning shape,
 * `layoutProcess(xml) -> Promise<string>`).
 */

declare module 'bpmn-moddle' {
  export interface ModdleWarning {
    message?: string;
    element?: { $type?: string; id?: string };
    property?: string;
    value?: string;
  }

  export interface ModdleParseResult {
    rootElement: Record<string, unknown> & { $type?: string; id?: string };
    elementsById: Record<string, Record<string, unknown> & { $type?: string; id?: string }>;
    references: unknown[];
    warnings: ModdleWarning[];
  }

  export class BpmnModdle {
    fromXML(xml: string): Promise<ModdleParseResult>;
    toXML(element: unknown): Promise<string>;
  }
}

declare module 'bpmn-auto-layout' {
  /** Lays out the semantic BPMN in `xml` and resolves the complete new XML
   * including a fresh BPMNDI part. Known limit of 1.3.0: only the FIRST
   * process is placed — participants, lanes, further pools, message flows
   * and text annotations are silently omitted (card D5 checks that). */
  export function layoutProcess(xml: string): Promise<string>;
}
