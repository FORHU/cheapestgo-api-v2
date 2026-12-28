import type { GolfCourse } from '@/repositories/golf.repository';
import type { PartnerCourse } from '@/lib/golf/partner/types';

/** What the clash rule needs of one of our published courses. */
export type OurCourse = Pick<GolfCourse, 'slug' | 'name' | 'country'>;

/** A partner course not shown, because it is one of ours. */
export interface HiddenPartnerCourse {
    slug:    string;
    name:    string;
    because: 'slug' | 'name';
    /** The slug of ours that it is. */
    ours:    string;
}

/** A name as the clash rule compares it: accents, case, spaces and punctuation set aside. */
const nameKey = (name: string, country: string) =>
    `${name.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '')}|${country.trim().toLowerCase()}`;

/**
 * The partner courses the storefront shows beside ours (spec §6.5, rule 5). A partner course with
 * the page slug of one of our published courses, or its name in the same country, is that course:
 * ours shows, and the partner's is hidden. Decided each time lists are merged, so it follows our
 * catalogue as the team changes it.
 */
export function visiblePartnerCourses(partner: PartnerCourse[], ours: OurCourse[]): { visible: PartnerCourse[]; hidden: HiddenPartnerCourse[] } {
    const slugs = new Set(ours.map((c) => c.slug));
    const names = new Map(ours.map((c) => [nameKey(c.name, c.country), c.slug]));
    const visible: PartnerCourse[] = [];
    const hidden: HiddenPartnerCourse[] = [];
    for (const c of partner) {
        const sameName = names.get(nameKey(c.name, c.country));
        if (slugs.has(c.slug)) hidden.push({ slug: c.slug, name: c.name, because: 'slug', ours: c.slug });
        else if (sameName) hidden.push({ slug: c.slug, name: c.name, because: 'name', ours: sameName });
        else visible.push(c);
    }
    return { visible, hidden };
}
