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

  /** Loose structural view of any moddle element (created or parsed). */
  export interface ModdleElementView {
    $type?: string;
    id?: string;
    set(key: string, value: unknown): void;
    [key: string]: unknown;
  }

  export interface ModdleParseResult {
    rootElement: ModdleElementView;
    elementsById: Record<string, ModdleElementView>;
    references: unknown[];
    warnings: ModdleWarning[];
  }

  export class BpmnModdle {
    fromXML(xml: string): Promise<ModdleParseResult>;
    /** Serialises the element; the result object carries `xml` (measured). */
    toXML(element: unknown, options?: { format?: boolean }): Promise<unknown>;
    create(type: string, properties?: Record<string, unknown>): ModdleElementView;
  }
}

declare module 'bpmn-auto-layout' {
  /** Lays out the semantic BPMN in `xml` and resolves the complete new XML
   * including a fresh BPMNDI part. Known limit of 1.3.0: only the FIRST
   * process is placed — participants, lanes, further pools, message flows
   * and text annotations are silently omitted (card D5 checks that). */
  export function layoutProcess(xml: string): Promise<string>;
}
