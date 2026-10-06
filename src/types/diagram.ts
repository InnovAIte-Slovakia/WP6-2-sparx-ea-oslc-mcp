export interface DiagramElement {
  id: string;
  label?: string;
  /** EA Object_Type: Actor, UseCase, Requirement, Boundary, ActivityPartition, … */
  type: string;
  width?: number;
  height?: number;
  /** t_object.Stereotype — distinguishes BPMN Lane from Pool, «domain» from plain Class, … */
  stereotype?: string;
  /**
   * Geometry the element already has on the diagram, in logical (positive-Y) coordinates.
   * Preserved rather than recomputed: sizes in real models are hand-tuned to label length,
   * and overwriting them with a per-type default is a visible regression.
   */
  existing?: { left: number; top: number; width: number; height: number };
  /** t_diagramobjects.Sequence — EA draws a HIGHER value FURTHER BACK. */
  sequence?: number;
  /** Boundary / Package / ActivityPartition — may enclose other elements. */
  isContainer?: boolean;
  /**
   * Enclosing element on the diagram. Derived from geometry, not stored: t_diagramobjects
   * has no ParentID column, so EA expresses diagram nesting purely by containment of rects.
   */
  parentId?: string;
}

export interface DiagramEdge {
  from: string;
  to: string;
  label?: string;
  /** t_connector.Connector_Type: Association, Aggregation, Realisation, ControlFlow, … */
  connectorType?: string;
  /** t_connector.Stereotype — e.g. «import» makes a Package connector a dependency, not containment. */
  connectorStereotype?: string;
  /** Guides placement only — no connector exists, nothing is drawn or scored (see ownershipEdges). */
  layoutOnly?: boolean;
}

export interface LayoutOptions {
  spacing?: number;
  nodeWidth?: number;
  nodeHeight?: number;
  direction?: "TB" | "LR" | "BT" | "RL";
}

export interface GraphMetrics {
  nodeCount: number;
  edgeCount: number;
  density: number;
  isDAG: boolean;
  averageDegree: number;
  stronglyConnectedComponents?: number;
  diagramType?: string;
  hasCycles: boolean;
}

export interface CachedLayout {
  hash: string;
  timestamp: number;
  algorithm: string;
  positions: Map<string, { x: number; y: number; width: number; height: number }>;
  metadata: {
    nodeCount: number;
    edgeCount: number;
    computeTime: number;
    version: string;
  };
}

export interface Position {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type PositionMap = Map<string, Position>;

export type LayoutAlgorithm =
  | "auto"
  | "dagre"
  | "d3-force"
  | "planar"
  | "graphviz-dot"
  | "graphviz-neato"
  | "graphviz-fdp"
  | "graphviz-circo"
  | "graphviz-twopi"
  | "elk-layered"
  | "elk-force"
  | "elk-circle"
  | "elk-tree";

export interface GraphvizOptions {
  format?: 'svg' | 'png' | 'json';
  engine?: 'dot' | 'neato' | 'fdp' | 'circo' | 'twopi';
  rankdir?: 'TB' | 'LR' | 'BT' | 'RL';
}

export interface ELKOptions {
  algorithm?: 'layered' | 'force' | 'circle' | 'tree';
  direction?: 'UP' | 'DOWN' | 'LEFT' | 'RIGHT';
  nodeSpacing?: number;
  edgeSpacing?: number;
}

export interface ELKGraph {
  id: string;
  layoutOptions: Record<string, any>;
  children: ELKNode[];
  edges: ELKEdge[];
}

export interface ELKNode {
  id: string;
  label?: string;
  width?: number;
  height?: number;
}

export interface ELKEdge {
  id: string;
  sources: string[];
  targets: string[];
}

export type Algorithm = 'dagre' | 'd3-force' | 'planar' | 'sequence' |
                  'graphviz-dot' | 'graphviz-neato' |
                  'graphviz-fdp' | 'graphviz-circo' | 'graphviz-twopi' |
                  'elk-layered' | 'elk-force' | 'elk-circle' | 'elk-tree';

export interface ComprehensiveSelectionResult {
  primaryAlgorithm: Algorithm;
  alternatives: Array<{ algorithm: Algorithm; score: number; reason: string }>;
  recommendation: string;
  metrics: any;
  confidence: number;
}
