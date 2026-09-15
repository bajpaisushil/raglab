import type { MetadataRoute } from 'next';

/**
 * Web app manifest.
 *
 * Installing matters here for a reason beyond convenience: an installed,
 * offline-capable RAGLab is the privacy claim made testable. Launch it with the
 * network off and the whole pipeline still runs, which is evidence no amount of
 * policy text can substitute for.
 */
export default function manifest(): MetadataRoute.Manifest {
  return {
    name: 'RAGLab — RAG experimentation laboratory',
    short_name: 'RAGLab',
    description:
      'Inspect, test and optimise a RAG pipeline: parsing, chunking, metadata, retrieval, context construction, answers and evaluation. Runs on your device.',
    start_url: '/',
    display: 'standalone',
    orientation: 'any',
    background_color: '#f8fafc',
    theme_color: '#2a78d6',
    categories: ['developertools', 'productivity', 'utilities'],
    icons: [
      { src: '/icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any' },
      { src: '/icon-maskable.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'maskable' },
    ],
    shortcuts: [
      { name: 'Chunk Inspector', url: '/chunks' },
      { name: 'Vector Inspector', url: '/vectors' },
      { name: 'Retrieval', url: '/retrieval' },
    ],
  };
}
