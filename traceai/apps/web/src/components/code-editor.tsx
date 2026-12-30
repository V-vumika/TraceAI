'use client';

import { useDarkMode } from '@/components/theme-toggle';
import Editor from '@monaco-editor/react';

type CodeEditorProps = {
  value: string;
  language: 'javascript' | 'json';
  onChange: (value: string) => void;
  height?: number;
};

export function CodeEditor({
  value,
  language,
  onChange,
  height = 180,
}: CodeEditorProps) {
  const isDark = useDarkMode();

  return (
    <div className="overflow-hidden rounded-md border">
      <Editor
        height={height}
        language={language}
        value={value}
        theme={isDark ? 'vs-dark' : 'light'}
        onChange={(next) => onChange(next ?? '')}
        options={{
          fontFamily: 'var(--font-jetbrains-mono), monospace',
          minimap: { enabled: false },
          fontSize: 13,
          tabSize: 2,
          wordWrap: 'on',
          scrollBeyondLastLine: false,
          automaticLayout: true,
        }}
      />
    </div>
  );
}