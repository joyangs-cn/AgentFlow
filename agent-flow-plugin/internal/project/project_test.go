package project

import (
	"os"
	"path/filepath"
	"sync"
	"testing"
)

func TestDetectPriorityAndFallbacks(t *testing.T) {
	// 4. Empty -> general
	if p := Detect(""); p.Key != "general" || p.Name != "general" {
		t.Fatalf("empty workspace got %+v", p)
	}

	// 3. Directory name fallback
	plainDir := filepath.Join(t.TempDir(), "my-plain-app")
	if err := os.MkdirAll(plainDir, 0o755); err != nil {
		t.Fatal(err)
	}
	p3 := Detect(plainDir)
	if p3.Key != "my-plain-app" || p3.Name != "my-plain-app" {
		t.Fatalf("dir fallback got %+v", p3)
	}

	// 2. Git remote & branch
	gitProj := filepath.Join(t.TempDir(), "checkout-dir")
	subDir := filepath.Join(gitProj, "src", "pkg")
	if err := os.MkdirAll(filepath.Join(gitProj, ".git"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(subDir, 0o755); err != nil {
		t.Fatal(err)
	}
	gitCfg := "[remote \"origin\"]\n\turl = git@github.com:acme/model-reporter.git\n"
	if err := os.WriteFile(filepath.Join(gitProj, ".git", "config"), []byte(gitCfg), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(gitProj, ".git", "HEAD"), []byte("ref: refs/heads/feat/v2\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	p2 := Detect(subDir)
	if p2.GitRepo != "github.com/acme/model-reporter" || p2.GitBranch != "feat/v2" || p2.Key != "github.com/acme/model-reporter" || p2.Name != "model-reporter" {
		t.Fatalf("git detection got %+v", p2)
	}

	// 1. .model-reporter.json overrides git/dir
	overrideJSON := `{"key":"custom-key","name":"Custom Project"}`
	if err := os.WriteFile(filepath.Join(gitProj, ".model-reporter.json"), []byte(overrideJSON), 0o644); err != nil {
		t.Fatal(err)
	}
	p1 := Detect(subDir)
	if p1.Key != "custom-key" || p1.Name != "Custom Project" || p1.GitBranch != "feat/v2" {
		t.Fatalf("override detection got %+v", p1)
	}
}

func TestDetectManifestProjectNames(t *testing.T) {
	// 1. package.json (scoped npm package)
	npmDir := filepath.Join(t.TempDir(), "random-folder-1")
	npmSub := filepath.Join(npmDir, "src")
	_ = os.MkdirAll(npmSub, 0o755)
	_ = os.WriteFile(filepath.Join(npmDir, "package.json"), []byte(`{"name":"@acme/billing-web"}`), 0o644)
	if p := Detect(npmSub); p.Key != "billing-web" || p.Name != "billing-web" {
		t.Fatalf("package.json got %+v", p)
	}

	// 2. go.mod with /v2 major version suffix
	goDir := filepath.Join(t.TempDir(), "random-folder-2")
	_ = os.MkdirAll(goDir, 0o755)
	_ = os.WriteFile(filepath.Join(goDir, "go.mod"), []byte("module github.com/acme/order-engine/v2\n\ngo 1.24\n"), 0o644)
	if p := Detect(goDir); p.Key != "order-engine" || p.Name != "order-engine" {
		t.Fatalf("go.mod got %+v", p)
	}

	// 3. pyproject.toml
	pyDir := filepath.Join(t.TempDir(), "random-folder-3")
	_ = os.MkdirAll(pyDir, 0o755)
	_ = os.WriteFile(filepath.Join(pyDir, "pyproject.toml"), []byte("[project]\nname = \"data-pipeline\"\nversion = \"0.1.0\"\n"), 0o644)
	if p := Detect(pyDir); p.Key != "data-pipeline" || p.Name != "data-pipeline" {
		t.Fatalf("pyproject.toml got %+v", p)
	}

	// 4. Cargo.toml
	rsDir := filepath.Join(t.TempDir(), "random-folder-4")
	_ = os.MkdirAll(rsDir, 0o755)
	_ = os.WriteFile(filepath.Join(rsDir, "Cargo.toml"), []byte("[package]\nname = \"fast-indexer\"\nversion = \"0.1.0\"\n"), 0o644)
	if p := Detect(rsDir); p.Key != "fast-indexer" || p.Name != "fast-indexer" {
		t.Fatalf("Cargo.toml got %+v", p)
	}

	// 5. pom.xml (prefers <name> over <parent><artifactId>)
	mvDir := filepath.Join(t.TempDir(), "random-folder-5")
	_ = os.MkdirAll(mvDir, 0o755)
	_ = os.WriteFile(filepath.Join(mvDir, "pom.xml"), []byte("<project><parent><artifactId>parent-bom</artifactId></parent><artifactId>pay-core</artifactId><name>Payment Core</name></project>"), 0o644)
	if p := Detect(mvDir); p.Key != "Payment Core" || p.Name != "Payment Core" {
		t.Fatalf("pom.xml got %+v", p)
	}

	// 6. settings.gradle.kts
	grDir := filepath.Join(t.TempDir(), "random-folder-6")
	_ = os.MkdirAll(grDir, 0o755)
	_ = os.WriteFile(filepath.Join(grDir, "settings.gradle.kts"), []byte("rootProject.name = \"gtgj-android\"\n"), 0o644)
	if p := Detect(grDir); p.Key != "gtgj-android" || p.Name != "gtgj-android" {
		t.Fatalf("settings.gradle.kts got %+v", p)
	}
}

func TestCacheDetectMatchesDetectAndIsConcurrencySafe(t *testing.T) {
	base := t.TempDir()
	gitDir := filepath.Join(base, "repo-a")
	subDir := filepath.Join(gitDir, "internal", "svc")
	plainDir := filepath.Join(base, "plain-b")
	for _, d := range []string{filepath.Join(gitDir, ".git"), subDir, plainDir} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	_ = os.WriteFile(filepath.Join(gitDir, ".git", "config"), []byte("[remote \"origin\"]\n\turl = https://github.com/acme/repo-a.git\n"), 0o644)
	_ = os.WriteFile(filepath.Join(gitDir, ".git", "HEAD"), []byte("ref: refs/heads/main\n"), 0o644)

	c := NewCache()
	paths := []string{"", subDir, filepath.Join(subDir, "."), plainDir}
	want := make([]string, len(paths))
	for i, p := range paths {
		want[i] = Detect(p).Key + "|" + Detect(p).Name + "|" + Detect(p).GitBranch
	}

	var wg sync.WaitGroup
	for g := 0; g < 8; g++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for iter := 0; iter < 10; iter++ {
				for i, p := range paths {
					got := c.Detect(p)
					sig := got.Key + "|" + got.Name + "|" + got.GitBranch
					if sig != want[i] {
						t.Errorf("cached detect mismatch for %q: got %q want %q", p, sig, want[i])
					}
				}
			}
		}()
	}
	wg.Wait()
}
