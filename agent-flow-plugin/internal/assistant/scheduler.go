package assistant

import (
	"context"
	"fmt"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	defaultInitialDelay = 8 * time.Second
	defaultTickInterval = 30 * time.Second
	scheduleGraceWindow = 5 * time.Minute
)

// DueJob describes a scheduled daily or weekly report that is due to run.
type DueJob struct {
	Kind        string // "daily" | "weekly"
	PeriodKey   string // "2006-01-02" or "2006-W02"
	TriggeredBy string // "schedule" | "catchup"
	ScheduledAt time.Time
}

// EvaluateDue determines which enabled daily/weekly report schedules are due at `now`.
// If loc is nil, time.Local is used.
func EvaluateDue(settings AssistantSettings, now time.Time, loc *time.Location) []DueJob {
	if loc == nil {
		loc = time.Local
	}
	localNow := now.In(loc)
	var jobs []DueJob

	if settings.DailyReport.Enabled {
		if job, ok := evaluateDailyDue(settings.DailyReport, localNow); ok {
			jobs = append(jobs, job)
		}
	}
	if settings.WeeklyReport.Enabled {
		if job, ok := evaluateWeeklyDue(settings.WeeklyReport, localNow); ok {
			jobs = append(jobs, job)
		}
	}
	return jobs
}

func evaluateDailyDue(sched ReportSchedule, localNow time.Time) (DueJob, bool) {
	if sched.WorkdaysOnly {
		wd := localNow.Weekday()
		if wd == time.Saturday || wd == time.Sunday {
			return DueJob{}, false
		}
	}
	hour, minute, ok := parseHHMM(sched.Time, 18, 0)
	if !ok {
		return DueJob{}, false
	}
	target := time.Date(localNow.Year(), localNow.Month(), localNow.Day(), hour, minute, 0, 0, localNow.Location())
	periodKey := localNow.Format("2006-01-02")
	if localNow.Before(target) || sched.LastRunPeriod == periodKey {
		return DueJob{}, false
	}
	trig := "schedule"
	if localNow.Sub(target) > scheduleGraceWindow {
		trig = "catchup"
	}
	return DueJob{
		Kind:        "daily",
		PeriodKey:   periodKey,
		TriggeredBy: trig,
		ScheduledAt: target,
	}, true
}

func evaluateWeeklyDue(sched ReportSchedule, localNow time.Time) (DueJob, bool) {
	hour, minute, ok := parseHHMM(sched.Time, 17, 30)
	if !ok {
		return DueJob{}, false
	}
	targetWD := sched.Weekday
	if targetWD < 0 || targetWD > 6 {
		targetWD = int(time.Friday)
	}

	// Find Monday of the current ISO week in localNow's location.
	curOffsetFromMon := (int(localNow.Weekday()) + 6) % 7
	monday := time.Date(localNow.Year(), localNow.Month(), localNow.Day()-curOffsetFromMon, 0, 0, 0, 0, localNow.Location())
	targetOffsetFromMon := (targetWD + 6) % 7
	targetDay := monday.AddDate(0, 0, targetOffsetFromMon)
	target := time.Date(targetDay.Year(), targetDay.Month(), targetDay.Day(), hour, minute, 0, 0, localNow.Location())

	isoYear, isoWeek := localNow.ISOWeek()
	periodKey := fmt.Sprintf("%04d-W%02d", isoYear, isoWeek)

	if localNow.Before(target) || sched.LastRunPeriod == periodKey {
		return DueJob{}, false
	}
	trig := "schedule"
	if localNow.Sub(target) > scheduleGraceWindow {
		trig = "catchup"
	}
	return DueJob{
		Kind:        "weekly",
		PeriodKey:   periodKey,
		TriggeredBy: trig,
		ScheduledAt: target,
	}, true
}

func parseHHMM(raw string, defH, defM int) (int, int, bool) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return defH, defM, true
	}
	parts := strings.Split(s, ":")
	if len(parts) != 2 {
		return 0, 0, false
	}
	h, err1 := strconv.Atoi(strings.TrimSpace(parts[0]))
	m, err2 := strconv.Atoi(strings.TrimSpace(parts[1]))
	if err1 != nil || err2 != nil || h < 0 || h > 23 || m < 0 || m > 59 {
		return 0, 0, false
	}
	return h, m, true
}

// ExecuteReportFunc executes a scheduled or catch-up report job.
type ExecuteReportFunc func(ctx context.Context, job DueJob) error

// Scheduler periodically checks daily/weekly report schedules and fires due jobs with catch-up support.
type Scheduler struct {
	store        *Store
	execute      ExecuteReportFunc
	now          func() time.Time
	loc          *time.Location
	initialDelay time.Duration
	tickInterval time.Duration

	mu      sync.Mutex
	running map[string]bool
}

// SchedulerOptions configures a background Scheduler.
type SchedulerOptions struct {
	Store        *Store
	Execute      ExecuteReportFunc
	Now          func() time.Time
	Location     *time.Location
	InitialDelay time.Duration
	TickInterval time.Duration
}

// NewScheduler constructs a Scheduler.
func NewScheduler(opts SchedulerOptions) *Scheduler {
	nowFn := opts.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	delay := opts.InitialDelay
	if delay <= 0 {
		delay = defaultInitialDelay
	}
	tick := opts.TickInterval
	if tick <= 0 {
		tick = defaultTickInterval
	}
	return &Scheduler{
		store:        opts.Store,
		execute:      opts.Execute,
		now:          nowFn,
		loc:          opts.Location,
		initialDelay: delay,
		tickInterval: tick,
		running:      make(map[string]bool),
	}
}

// Start runs the scheduler loop until ctx is canceled.
func (s *Scheduler) Start(ctx context.Context) {
	go func() {
		timer := time.NewTimer(s.initialDelay)
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-timer.C:
		}
		s.CheckOnce(ctx)

		ticker := time.NewTicker(s.tickInterval)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				s.CheckOnce(ctx)
			}
		}
	}()
}

// CheckOnce evaluates due schedules once and launches non-overlapping goroutines for due jobs.
func (s *Scheduler) CheckOnce(ctx context.Context) {
	if s.store == nil || s.execute == nil || ctx.Err() != nil {
		return
	}
	settings, err := s.store.LoadSettings()
	if err != nil {
		return
	}
	dueJobs := EvaluateDue(settings, s.now(), s.loc)
	for _, job := range dueJobs {
		s.mu.Lock()
		if s.running[job.Kind] {
			s.mu.Unlock()
			continue
		}
		s.running[job.Kind] = true
		s.mu.Unlock()

		go func(j DueJob) {
			defer func() {
				s.mu.Lock()
				delete(s.running, j.Kind)
				s.mu.Unlock()
			}()
			runCtx, cancel := context.WithTimeout(ctx, 5*time.Minute)
			defer cancel()
			_ = s.execute(runCtx, j)
		}(job)
	}
}
