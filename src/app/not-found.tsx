import Link from 'next/link';
import { Compass } from 'lucide-react';
import { Card, CardContent } from '@/components/ui/card';
import { Button } from '@/components/ui/button';

export default function NotFound() {
  return (
    <div className="mx-auto max-w-xl py-10">
      <Card>
        <CardContent className="space-y-3 py-8 text-center">
          <Compass className="mx-auto h-7 w-7 text-muted-foreground" />
          <div className="space-y-1">
            <h2 className="text-sm font-semibold">No such page</h2>
            <p className="text-xs text-muted-foreground">That route is not part of RAGLab.</p>
          </div>
          <Button asChild size="sm">
            <Link href="/">Back to the workspace</Link>
          </Button>
        </CardContent>
      </Card>
    </div>
  );
}
