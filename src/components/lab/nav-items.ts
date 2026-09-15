import {
  LayoutDashboard,
  FlaskConical,
  FileText,
  Blocks,
  Database,
  Search,
  ClipboardCheck,
  GitCompareArrows,
  Activity,
  type LucideIcon,
} from 'lucide-react';

export interface NavItem {
  href: string;
  label: string;
  short: string;
  icon: LucideIcon;
  description: string;
  /** Pipeline step this page corresponds to, for the progress rail. */
  step?: number;
}

export const NAV_ITEMS: NavItem[] = [
  {
    href: '/',
    label: 'Dashboard',
    short: 'Dashboard',
    icon: LayoutDashboard,
    description: 'Experiment workspace: start, configure and run the whole loop.',
  },
  {
    href: '/experiments',
    label: 'Experiments',
    short: 'Experiments',
    icon: FlaskConical,
    description: 'Live experiments in this session, their TTL and their configuration.',
  },
  {
    href: '/document',
    label: 'Document Inspector',
    short: 'Document',
    icon: FileText,
    description: 'Parsed blocks, inferred structure and what was extracted vs guessed.',
    step: 1,
  },
  {
    href: '/chunks',
    label: 'Chunk Inspector',
    short: 'Chunks',
    icon: Blocks,
    description: 'Chunking playground: strategy, size, overlap, metadata, statistics.',
    step: 2,
  },
  {
    href: '/vectors',
    label: 'Vector Inspector',
    short: 'Vectors',
    icon: Database,
    description: 'What is actually in the index: vectors, dimensions, stored metadata.',
    step: 3,
  },
  {
    href: '/retrieval',
    label: 'Retrieval',
    short: 'Retrieval',
    icon: Search,
    description: 'Query the index and inspect every stage from embedding to final context.',
    step: 4,
  },
  {
    href: '/evaluation',
    label: 'Evaluation',
    short: 'Evaluation',
    icon: ClipboardCheck,
    description: 'Test cases, retrieval and answer metrics, with their limitations stated.',
    step: 5,
  },
  {
    href: '/comparison',
    label: 'Comparison',
    short: 'Comparison',
    icon: GitCompareArrows,
    description: 'Run the same evaluation set across configurations and compare.',
    step: 6,
  },
  {
    href: '/trace',
    label: 'Execution Trace',
    short: 'Trace',
    icon: Activity,
    description: 'Timeline of every pipeline stage, with warnings.',
  },
];
