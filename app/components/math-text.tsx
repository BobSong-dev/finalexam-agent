"use client";

import { useEffect, useRef } from "react";
import "katex/dist/katex.min.css";

import { mathParts } from "@/lib/math-text";

function Formula({ source }: { source: string }) {
  const node = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const target = node.current;
    if (!target) return;
    let active = true;
    const displayMode = source.startsWith("$$") || source.startsWith("\\[");
    const trim = displayMode || source.startsWith("\\(") ? 2 : source.startsWith("$") ? 1 : 0;
    const tex = trim ? source.slice(trim, -trim) : source;
    void import("katex")
      .then(({ default: katex }) => {
        if (!active) return;
        katex.render(tex, target, {
          displayMode,
          trust: false,
          maxSize: 8,
          maxExpand: 200,
          throwOnError: true,
          strict: "ignore",
        });
      })
      .catch(() => {
        if (active) target.textContent = source;
      });
    return () => {
      active = false;
    };
  }, [source]);
  return (
    <span className="math-formula" ref={node}>
      {source}
    </span>
  );
}

export default function MathText({ text }: { text: string }) {
  return mathParts(text).map((part, i) =>
    i % 2 === 1 ? <Formula key={i + ":" + part} source={part} /> : part,
  );
}
