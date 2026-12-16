package config

import (
	"os"
	"path/filepath"
	"testing"

	"modelreporter/agent-flow/internal/model"
)

func TestSaveLoadAndEnvOverrides(t *testing.T) {
	home := t.TempDir()
	t.Setenv(EnvHome, home)
	t.Setenv(EnvServerURL, "")
	t.Setenv(EnvAPIKey, "")
	t.Setenv(EnvOrg, "")
	t.Setenv(EnvEmployeeID, "")
	t.Setenv(EnvEmployeeName, "")
	t.Setenv(EnvEmployeeEmail, "")
	t.Setenv(EnvDepartment, "")
	t.Setenv(EnvLanguage, "")

	cfg := Config{
		ServerURL: "http://localhost:3100/",
		APIKey:    "secret-token",
		Org:       "geekcloud",
		Language:  "en",
		Employee: model.Employee{
			ID:         "emp-1",
			Name:       "Alice",
			Email:      "alice@example.com",
			Department: "AI",
		},
	}
	if err := Save("", cfg); err != nil {
		t.Fatalf("Save failed: %v", err)
	}

	loaded, err := Load()
	if err != nil {
		t.Fatalf("Load failed: %v", err)
	}
	if loaded.ServerURL != "http://localhost:3100" {
		t.Fatalf("ServerURL=%q, want trimmed URL", loaded.ServerURL)
	}
	if loaded.APIKey != "secret-token" || loaded.Org != "geekcloud" || loaded.Employee.ID != "emp-1" || loaded.Language != "en" {
		t.Fatalf("unexpected loaded config: %+v", loaded)
	}

	info, err := os.Stat(filepath.Join(home, configFileName))
	if err != nil {
		t.Fatalf("Stat failed: %v", err)
	}
	if info.Mode().Perm() != 0o600 {
		t.Fatalf("perm=%o, want 0600", info.Mode().Perm())
	}

	t.Setenv(EnvServerURL, "https://reporter.internal/")
	t.Setenv(EnvAPIKey, "env-token")
	t.Setenv(EnvOrg, "starfleet")
	t.Setenv(EnvEmployeeID, "emp-env")
	t.Setenv(EnvEmployeeName, "Bob")
	t.Setenv(EnvDepartment, "Platform")
	t.Setenv(EnvLanguage, "zh-CN")

	overridden, err := Load()
	if err != nil {
		t.Fatalf("Load with env failed: %v", err)
	}
	if overridden.ServerURL != "https://reporter.internal" ||
		overridden.APIKey != "env-token" ||
		overridden.Org != "starfleet" ||
		overridden.Employee.ID != "emp-env" ||
		overridden.Employee.Name != "Bob" ||
		overridden.Employee.Department != "Platform" ||
		overridden.Language != "zh-CN" {
		t.Fatalf("unexpected overridden config: %+v", overridden)
	}

	rawLoaded, err := LoadFileFrom(home)
	if err != nil {
		t.Fatalf("LoadFileFrom failed: %v", err)
	}
	if rawLoaded.Language != "en" {
		t.Fatalf("LoadFileFrom Language=%q, want en", rawLoaded.Language)
	}

	emptyHome := t.TempDir()
	t.Setenv(EnvHome, emptyHome)
	t.Setenv(EnvServerURL, "")
	defaultCfg, err := Load()
	if err != nil {
		t.Fatalf("Load default failed: %v", err)
	}
	if defaultCfg.ServerURL != DefaultServerURL {
		t.Fatalf("default ServerURL=%q, want %q", defaultCfg.ServerURL, DefaultServerURL)
	}
}
