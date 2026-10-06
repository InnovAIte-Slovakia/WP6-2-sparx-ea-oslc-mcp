import crypto from 'crypto';
import { DiagramEdge, DiagramElement } from '../types/diagram.js';

export interface CacheConfig {
  cacheDir?: string;
  ttl?: number;
}

interface CachedLayoutRecord {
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

export default class LayoutCache {
  private readonly cache: Map<string, CachedLayoutRecord>;
  private readonly cacheDir: string;
  private readonly ttl: number;

  constructor(config: CacheConfig = {}) {
    this.cache = new Map();
    this.cacheDir = config.cacheDir || './.layout-cache';
    this.ttl = config.ttl || 7 * 24 * 60 * 60 * 1000;
  }

  generateHash(elements: DiagramElement[], edges: DiagramEdge[]): string {
    const data = JSON.stringify({
      elements: elements.map(e => ({ id: e.id, type: e.type })),
      edges: edges.map(e => ({ from: e.from, to: e.to }))
    });

    return crypto.createHash('sha256').update(data).digest('hex');
  }

  async getLayout(diagramId: string | number, hash: string, algorithm: string): Promise<CachedLayoutRecord | null> {
    const key = `${diagramId}_${algorithm}`;
    const value = this.cache.get(key);
    if (!value) {
      return null;
    }

    const expired = Date.now() - value.timestamp > this.ttl;
    if (expired || value.hash !== hash) {
      this.cache.delete(key);
      return null;
    }

    return value;
  }

  async saveLayout(
    diagramId: string | number,
    hash: string,
    algorithm: string,
    positions: Map<string, { x: number; y: number; width: number; height: number }>,
    computeTime: number,
    edgeCount = 0
  ): Promise<void> {
    const key = `${diagramId}_${algorithm}`;
    this.cache.set(key, {
      hash,
      timestamp: Date.now(),
      algorithm,
      positions,
      metadata: {
        nodeCount: positions.size,
        edgeCount,
        computeTime,
        version: '1.0'
      }
    });
  }

  async invalidate(diagramId?: string | number): Promise<void> {
    if (diagramId !== undefined) {
      const prefix = `${diagramId}_`;
      for (const key of this.cache.keys()) {
        if (key.startsWith(prefix)) {
          this.cache.delete(key);
        }
      }
      return;
    }

    this.cache.clear();
  }

  async getStats(): Promise<{ inMemorySize: number; diskSize: number; cacheDir: string }> {
    return {
      inMemorySize: this.cache.size,
      diskSize: 0,
      cacheDir: this.cacheDir
    };
  }

  // Backward-compatible helpers
  public set(key: string, value: any): void {
    this.cache.set(key, {
      hash: key,
      timestamp: Date.now(),
      algorithm: 'manual',
      positions: new Map<string, { x: number; y: number; width: number; height: number }>(),
      metadata: {
        nodeCount: 0,
        edgeCount: 0,
        computeTime: 0,
        version: 'legacy'
      },
      ...(value ?? {})
    });
  }

  public get(key: string): any | null {
    return this.cache.get(key) ?? null;
  }

  public clear(): void {
    this.cache.clear();
  }
}
