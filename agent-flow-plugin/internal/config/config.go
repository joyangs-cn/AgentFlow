package config

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"

	"modelreporter/agent-flow/internal/i18n"
	"modelreporter/agent-flow/internal/model"
)

const (
	DefaultServerURL  = "https://agent-reporter.modelpk.cn"
	EnvHome           = "MODEL_REPORTER_HOME"
	EnvServerURL      = "MODEL_REPORTER_SERVER_URL"
	EnvAPIKey         = "MODEL_REPORTER_API_KEY"
	EnvOrg            = "MODEL_REPORTER_ORG"
	EnvEmployeeID     = "MODEL_REPORTER_EMPLOYEE_ID"
	EnvEmployeeName   = "MODEL_REPORTER_EMPLOYEE_NAME"
	EnvEmployeeEmail  = "MODEL_REPORTER_EMPLOYEE_EMAIL"
	EnvDepartment     = "MODEL_REPORTER_DEPARTMENT"
	EnvLanguage       = "MODEL_REPORTER_LANG"
	defaultDirName    = ".model-reporter"
	configFileName    = "config.json"
	queueDirName      = "queue"
	stateDirName      = "state"
	lockFileName      = "flush.lock"
)

// Config holds persisted and environment-overridden settings.
type Config struct {
	ServerURL     string         `json:"server_url"`
	APIKey        string         `json:"api_key,omitempty"`
	Org           string         `json:"org,omitempty"`
	InitialSyncAt string         `json:"initial_sync_at,omitempty"`
	Language      string         `json:"language,omitempty"`
	Employee      model.Employee `json:"employee"`
}

// HomeDir returns the base directory for model-reporter data (~/.model-reporter by default).
func HomeDir() (string, error) {
	if v := strings.TrimSpace(os.Getenv(EnvHome)); v != "" {
		return filepath.Clean(v), nil
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(home, defaultDirName), nil
}

// ConfigPath returns the path to config.json inside the given home dir (or default HomeDir if empty).
func ConfigPath(homeDir string) (string, error) {
	if homeDir == "" {
		var err error
		homeDir, err = HomeDir()
		if err != nil {
			return "", err
		}
	}
	return filepath.Join(homeDir, configFileName), nil
}

// QueueDir returns the queue directory path.
func QueueDir(homeDir string) (string, error) {
	if homeDir == "" {
		var err error
		homeDir, err = HomeDir()
		if err != nil {
			return "", err
		}
	}
	return filepath.Join(homeDir, queueDirName), nil
}

// StateDir returns the state directory path.
func StateDir(homeDir string) (string, error) {
	if homeDir == "" {
		var err error
		homeDir, err = HomeDir()
		if err != nil {
			return "", err
		}
	}
	return filepath.Join(homeDir, stateDirName), nil
}

// LockFilePath returns the flush lock file path.
func LockFilePath(homeDir string) (string, error) {
	if homeDir == "" {
		var err error
		homeDir, err = HomeDir()
		if err != nil {
			return "", err
		}
	}
	return filepath.Join(homeDir, lockFileName), nil
}

// Load reads config.json from the default or MODEL_REPORTER_HOME directory and applies env overrides.
func Load() (Config, error) {
	return LoadFrom("")
}

// LoadFrom reads config.json from homeDir (or default HomeDir if empty) and applies env overrides.
// LoadFileFrom reads config.json inside homeDir without applying environment overrides.
func LoadFileFrom(homeDir string) (Config, error) {
	var cfg Config
	path, err := ConfigPath(homeDir)
	if err != nil {
		return cfg, err
	}

	data, err := os.ReadFile(path)
	if err != nil {
		if !errors.Is(err, os.ErrNotExist) {
			return cfg, err
		}
	} else if len(strings.TrimSpace(string(data))) > 0 {
		if err := json.Unmarshal(data, &cfg); err != nil {
			return cfg, err
		}
		// Support legacy "token" alias if "api_key" was not set.
		if cfg.APIKey == "" {
			var raw struct {
				Token string `json:"token"`
			}
			if json.Unmarshal(data, &raw) == nil && raw.Token != "" {
				cfg.APIKey = raw.Token
			}
		}
	}

	if norm, ok := i18n.ParsePreference(cfg.Language); ok {
		cfg.Language = norm
	} else {
		cfg.Language = ""
	}
	cfg.ServerURL = strings.TrimRight(strings.TrimSpace(cfg.ServerURL), "/")
	if cfg.ServerURL == "" {
		cfg.ServerURL = DefaultServerURL
	}
	return cfg, nil
}

// LoadFrom reads config.json inside homeDir (or default HomeDir if empty) and applies env overrides.
func LoadFrom(homeDir string) (Config, error) {
	cfg, err := LoadFileFrom(homeDir)
	if err != nil {
		return cfg, err
	}
	applyEnvOverrides(&cfg)
	cfg.ServerURL = strings.TrimRight(strings.TrimSpace(cfg.ServerURL), "/")
	if cfg.ServerURL == "" {
		cfg.ServerURL = DefaultServerURL
	}
	return cfg, nil
}

// Save writes cfg to config.json inside homeDir (or default HomeDir if empty).
func Save(homeDir string, cfg Config) error {
	path, err := ConfigPath(homeDir)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	cfg.ServerURL = strings.TrimRight(strings.TrimSpace(cfg.ServerURL), "/")
	if norm, ok := i18n.ParsePreference(cfg.Language); ok {
		cfg.Language = norm
	}
	data, err := json.MarshalIndent(cfg, "", "  ")
	if err != nil {
		return err
	}
	data = append(data, '\n')

	tmpPath := path + ".tmp"
	if err := os.WriteFile(tmpPath, data, 0o600); err != nil {
		return err
	}
	return os.Rename(tmpPath, path)
}

func applyEnvOverrides(cfg *Config) {
	if v := strings.TrimSpace(os.Getenv(EnvServerURL)); v != "" {
		cfg.ServerURL = v
	}
	if v := strings.TrimSpace(os.Getenv(EnvAPIKey)); v != "" {
		cfg.APIKey = v
	}
	if v := strings.TrimSpace(os.Getenv(EnvOrg)); v != "" {
		cfg.Org = v
	}
	if v := strings.TrimSpace(os.Getenv(EnvEmployeeID)); v != "" {
		cfg.Employee.ID = v
	}
	if v := strings.TrimSpace(os.Getenv(EnvEmployeeName)); v != "" {
		cfg.Employee.Name = v
	}
	if v := strings.TrimSpace(os.Getenv(EnvEmployeeEmail)); v != "" {
		cfg.Employee.Email = v
	}
	if v := strings.TrimSpace(os.Getenv(EnvDepartment)); v != "" {
		cfg.Employee.Department = v
	}
	if v := strings.TrimSpace(os.Getenv(EnvLanguage)); v != "" {
		if norm := i18n.Normalize(v); norm != "" {
			cfg.Language = norm
		}
	}
}
