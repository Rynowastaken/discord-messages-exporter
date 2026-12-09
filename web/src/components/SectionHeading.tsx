interface SectionHeadingProps {
  id: string;
  title: string;
  meta?: string;
  code?: string;
}

export default function SectionHeading({
  id,
  title,
  meta,
  code,
}: SectionHeadingProps) {
  return (
    <div className="archive-section">
      {code ? (
        <div className="archive-section-rail">
          <span className="archive-code">{code}</span>
          <span className="archive-rule" aria-hidden="true" />
          <span className="archive-dot" aria-hidden="true" />
        </div>
      ) : null}
      <h2 id={id} className="section-title archive-section-title">
        {title}
      </h2>
      {meta ? <p className="section-meta archive-section-sub">{meta}</p> : null}
    </div>
  );
}
