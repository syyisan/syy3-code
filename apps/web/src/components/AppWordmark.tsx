import type { SVGProps } from "react";

import logoUrl from "../../../../assets/syy3code/logo-small.svg";

/** The syy3code logo. */
export function AppWordmark(props: SVGProps<SVGSVGElement>) {
  return (
    <svg {...props} viewBox="0 0 234.1 207.86" xmlns="http://www.w3.org/2000/svg">
      {/* An image keeps the logo's own stylesheet from reaching the page. */}
      <image href={logoUrl} width="234.1" height="207.86" />
    </svg>
  );
}
