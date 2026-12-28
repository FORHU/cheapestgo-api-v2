import { describe, it, expect } from 'vitest';
import { visiblePartnerCourses } from '@/lib/golf/partner/merge';
import { partnerCourse } from './golfPartner.fixtures';

/** A partner course that is one of ours shows as ours (spec §6.5, rule 5). */

const ours = (slug: string, name: string, country: string) => ({ slug, name, country });

describe('visiblePartnerCourses', () => {
    it('shows every partner course that is none of ours', () => {
        const partner = [partnerCourse(), partnerCourse({ id: 'deemples:c-2', slug: 'river-hills', name: 'River Hills', country: 'Thailand' })];
        expect(visiblePartnerCourses(partner, [ours('wack-wack', 'Wack Wack', 'Philippines')])).toEqual({ visible: partner, hidden: [] });
    });

    it('hides one with the page slug of one of ours', () => {
        expect(visiblePartnerCourses([partnerCourse()], [ours('palm-ridge-golf-club', 'Palm Ridge', 'Malaysia')])).toEqual({
            visible: [],
            hidden: [{ slug: 'palm-ridge-golf-club', name: 'Palm Ridge Golf Club', because: 'slug', ours: 'palm-ridge-golf-club' }],
        });
    });

    it("hides one with the name of one of ours in the same country, however either is written", () => {
        const out = visiblePartnerCourses([partnerCourse()], [ours('palm-ridge-kl', 'PALM RIDGE  golf-club', 'malaysia')]);
        expect(out.hidden).toEqual([{ slug: 'palm-ridge-golf-club', name: 'Palm Ridge Golf Club', because: 'name', ours: 'palm-ridge-kl' }]);
    });

    it('sets accents aside when comparing names', () => {
        const theirs = partnerCourse({ slug: 'club-de-golf-senorial', name: 'Club de Golf Señorial' });
        expect(visiblePartnerCourses([theirs], [ours('senorial', 'Club de Golf Senorial', 'Malaysia')]).visible).toEqual([]);
    });

    it('keeps one with the same name in another country', () => {
        expect(visiblePartnerCourses([partnerCourse()], [ours('palm-ridge-ph', 'Palm Ridge Golf Club', 'Philippines')]).visible).toHaveLength(1);
    });
});
