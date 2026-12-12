import type { LucideIcon } from "lucide-react";
import type { ReactNode } from "react";

export const SettingsSection = ({
  icon: Icon,
  title,
  description,
  children,
}: {
  readonly icon: LucideIcon;
  readonly title: string;
  readonly description?: string;
  readonly children: ReactNode;
}) => (
  <section className="settings-section">
    <header>
      <h3>
        <Icon size={17} aria-hidden="true" />
        {title}
      </h3>
      {description ? <p>{description}</p> : null}
    </header>
    {children}
  </section>
);
