import { z } from 'zod';
import { dbService } from '../server/db.js';
import { ToolDefinition } from './ToolRegistry.js';
import { isIsoDate } from '../utils/timezone.js';

/**
 * Study tools — read-only views over data the student entered in the Study Tracking space
 * and their profile. Nothing here is inferred or defaulted: an empty record is reported as
 * empty so no agent can present invented academic information as fact.
 */

function daysBetween(from: string, to: string): number {
  const a = Date.UTC(Number(from.slice(0, 4)), Number(from.slice(5, 7)) - 1, Number(from.slice(8, 10)));
  const b = Date.UTC(Number(to.slice(0, 4)), Number(to.slice(5, 7)) - 1, Number(to.slice(8, 10)));
  return Math.round((b - a) / 86400000);
}

const getStudentProfile: ToolDefinition = {
  name: 'get_student_profile',
  description: 'Read the student\'s profile: name, preferred language, academic level, institution, field of study and timezone.',
  kind: 'read',
  inputSchema: z.object({}),
  outputSchema: z.object({
    full_name: z.string().nullable(),
    language: z.string().nullable(),
    academic_level: z.string().nullable(),
    institution: z.string().nullable(),
    field_of_study: z.string().nullable(),
    timezone: z.string()
  }),
  handler(_input, ctx) {
    const profile = dbService.getProfile(ctx.userId) as any;
    return {
      data: {
        full_name: profile?.full_name || null,
        language: profile?.language || null,
        academic_level: profile?.academic_level || null,
        institution: profile?.institution || null,
        field_of_study: profile?.field_of_study || null,
        timezone: ctx.timezone
      }
    };
  }
};

const SubjectView = z.object({ name: z.string(), confidence: z.number() });
const UpcomingView = z.object({ label: z.string(), date: z.string(), days_left: z.number() });

const getStudyTrackingData: ToolDefinition = {
  name: 'get_study_tracking_data',
  description: 'Read the student\'s study tracking records: subjects with confidence levels, weak subjects, exam and assessment dates, study preferences and the saved weekly study timetable.',
  kind: 'read',
  inputSchema: z.object({}),
  outputSchema: z.object({
    has_data: z.boolean(),
    subjects: z.array(SubjectView),
    weak_subjects: z.array(SubjectView),
    upcoming: z.array(UpcomingView),
    hours_per_day: z.number().nullable(),
    preferred_window: z.string().nullable(),
    available_days: z.array(z.string()),
    timetable: z.array(z.object({ day: z.string(), slots: z.array(z.object({ time: z.string(), activity: z.string() })) }))
  }),
  handler(_input, ctx) {
    // Read without creating: an absent record stays absent.
    const tracking = (dbService.getDb().study_tracking || []).find(st => st.user_id === ctx.userId);
    const subjects = (tracking?.subjects || [])
      .filter(s => s && typeof s.name === 'string' && s.name.trim())
      .map(s => ({ name: s.name.trim(), confidence: Number.isFinite(Number(s.level)) ? Number(s.level) : 0 }));
    const weak = subjects.filter(s => s.confidence < 50).sort((a, b) => a.confidence - b.confidence);

    const upcoming: Array<z.infer<typeof UpcomingView>> = [];
    const pushDate = (label: string, date?: string) => {
      if (date && isIsoDate(date) && date >= ctx.now.date) {
        upcoming.push({ label, date, days_left: daysBetween(ctx.now.date, date) });
      }
    };
    pushDate('Exams', tracking?.normal_exam_date);
    pushDate('Continuous assessment', tracking?.continuous_assessment_date);
    for (const exam of dbService.getExams(ctx.userId)) {
      // Exams mirrored from tracked subjects share the tracking exam date; list distinct ones only.
      if (exam.exam_date && exam.exam_date !== tracking?.normal_exam_date) pushDate(`Exam: ${exam.course}`, exam.exam_date);
    }
    upcoming.sort((a, b) => a.date.localeCompare(b.date));

    const hasData = subjects.length > 0 || upcoming.length > 0;
    return {
      data: {
        has_data: hasData,
        subjects,
        weak_subjects: weak,
        upcoming: upcoming.slice(0, 10),
        hours_per_day: hasData && tracking?.hours_per_day ? tracking.hours_per_day : null,
        preferred_window: hasData && tracking?.preferred_start_time && tracking?.preferred_end_time
          ? `${tracking.preferred_start_time} - ${tracking.preferred_end_time}`
          : null,
        available_days: hasData ? (tracking?.available_days || []) : [],
        timetable: (tracking?.study_plan || []).slice(0, 7).map(day => ({
          day: day.day,
          slots: (day.slots || []).slice(0, 8).map(slot => ({ time: String(slot.time || ''), activity: String(slot.activity || '') }))
        }))
      }
    };
  }
};

export const studyTools: ToolDefinition[] = [getStudentProfile, getStudyTrackingData];
