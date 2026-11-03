// import { ToolResultBlockSchema } from '@modelcontextprotocol/sdk/types';
// import { Logger } from "./logger.js";

// const logger = new Logger('handlers');

// export async function handleAutoLayout(
//   args: {
//     diagramId: number;
//     algorithm?: string;
//     forceRecompute?: boolean;
//     options?: any;
//   },
//   context: any
// ): Promise<ToolResultBlockSchema> {
//   const { diagramId, algorithm = 'auto', forceRecompute = false, options = {} } = args;
//   const { selector, cache, layoutEngines, sparxClient } = context;

//   logger.info(`Processing diagram ${diagramId}...`);
//   const startTime = Date.now();

//   try {
//     // Load from Sparx EA
//     const objects = await sparxClient.getDiagramObjects(diagramId);
//     const connectors = await sparxClient.getDiagramConnectors(diagramId);

//     if (objects.length === 0) {
//       return {
//         type: 'tool-result',
//         content: [
//           {
//             type: 'text',
//             text: `Diagram ${diagramId} is empty`,
//           },
//         ],
//       };
//     }

//     // Convert to internal format
//     const elements = objects.map((obj: any) => ({
//       id: String(obj.ElementID),
//       label: obj.ElementName,
//       type: obj.ElementType,
//       width: 100,
//       height: 40,
//     }));

//     const edges = connectors.map((conn: any) => ({
//       from: String(conn.SourceID),
//       to: String(conn.TargetID),
//       label: conn.ConnectorName,
//     }));

//     // Generate hash
//     const hash = cache.generateHash(elements, edges);

//     // Check cache
//     let selectedAlgorithm = algorithm;
//     let positions: Map<string, any>;
//     let fromCache = false;
//     let computeTime = 0;

//     if (!forceRecompute) {
//       const cachedLayout = await cache.getLayout(diagramId, hash, algorithm);
//       if (cachedLayout) {
//         positions = cachedLayout.positions;
//         selectedAlgorithm = cachedLayout.algorithm;
//         fromCache = true;
//         computeTime = cachedLayout.metadata.computeTime;
//       }
//     }

//     // If not cached, apply layout
//     if (!fromCache) {
//       const selection = selector.selectAlgorithm(elements, edges);
//       if (algorithm === 'auto') {
//         selectedAlgorithm = selection.primaryAlgorithm;
//       }

//       logger.info(
//         `Selected algorithm: ${selectedAlgorithm} (confidence: ${(selection.confidence * 100).toFixed(1)}%)`
//       );

//       // Apply layout
//       const layoutStartTime = Date.now();
//       const engine = layoutEngines[selectedAlgorithm as keyof typeof layoutEngines] as any;
//       if (!engine) {
//         throw new Error(`Unknown algorithm: ${selectedAlgorithm}`);
//       }

//       positions = engine.apply(elements, edges, options);
//       computeTime = Date.now() - layoutStartTime;

//       // Save to cache
//       await cache.saveLayout(diagramId, hash, selectedAlgorithm, positions, computeTime);
//     }

//     // Update in Sparx EA
//     let updatedCount = 0;
//     for (const [id, pos] of positions.entries()) {
//       try {
//         await sparxClient.updateDiagramObject(diagramId, parseInt(id), {
//           l: Math.round(pos.x),
//           r: Math.round(pos.x + pos.width),
//           t: Math.round(pos.y),
//           b: Math.round(pos.y + pos.height),
//         });
//         updatedCount++;
//       } catch (error) {
//         logger.error(`Failed to update object ${id}:`, error);
//       }
//     }

//     const totalTime = Date.now() - startTime;
//     const cacheStats = await cache.getStats();

//     const result = {
//       diagramId,
//       elements: elements.length,
//       connectors: edges.length,
//       algorithm: selectedAlgorithm,
//       updatedObjects: updatedCount,
//       computeTime,
//       fromCache,
//       totalTime,
//       cacheInfo: {
//         inMemory: cacheStats.inMemorySize,
//         diskSize: `${(cacheStats.diskSize / 1024).toFixed(2)} KB`,
//       },
//       timestamp: new Date().toISOString(),
//     };

//     return {
//       type: 'tool-result',
//       content: [
//         {
//           type: 'text',
//           text: `Layout Complete\n\n${JSON.stringify(result, null, 2)}`,
//         },
//       ],
//     };
//   } catch (error) {
//     throw error;
//   }
// }

// export async function handleAnalyzeDiagram(
//   args: { diagramId: number },
//   context: any
// ): Promise<ToolResultBlockSchema> {
//   const { diagramId } = args;
//   const { selector, sparxClient } = context;

//   logger.info(`Analyzing diagram ${diagramId}...`);

//   const objects = await sparxClient.getDiagramObjects(diagramId);
//   const connectors = await sparxClient.getDiagramConnectors(diagramId);

//   const elements = objects.map((obj: any) => ({
//     id: String(obj.ElementID),
//     label: obj.ElementName,
//     type: obj.ElementType,
//   }));

//   const edges = connectors.map((conn: any) => ({
//     from: String(conn.SourceID),
//     to: String(conn.TargetID),
//   }));

//   const selection = selector.selectAlgorithm(elements, edges);

//   return {
//     type: 'tool-result',
//     content: [
//       {
//         type: 'text',
//         text: `Diagram Analysis\n\n${JSON.stringify(selection, null, 2)}`,
//       },
//     ],
//   };
// }

// export async function handleCacheStats(cache: any): Promise<ToolResultBlockSchema> {
//   const stats = await cache.getStats();

//   return {
//     type: 'tool-result',
//     content: [
//       {
//         type: 'text',
//         text: `💾 Cache Statistics\n\n${JSON.stringify(stats, null, 2)}`,
//       },
//     ],
//   };
// }

// export async function handleInvalidateCache(
//   args: { diagramId?: number },
//   cache: any
// ): Promise<ToolResultBlockSchema> {
//   const { diagramId } = args;

//   if (diagramId) {
//     await cache.invalidate(diagramId);
//     return {
//       type: 'tool-result',
//       content: [
//         {
//           type: 'text',
//           text: `Cache invalidated for diagram ${diagramId}`,
//         },
//       ],
//     };
//   }

//   return {
//     type: 'tool-result',
//     content: [
//       {
//         type: 'text',
//         text: `Please provide diagramId to invalidate`,
//       },
//     ],
//   };
// }