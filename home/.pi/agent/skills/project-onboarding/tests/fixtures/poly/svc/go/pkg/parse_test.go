package pkg

import "testing"

func FuzzParse(f *testing.F) { f.Fuzz(func(t *testing.T, s string) {}) }
func TestX(t *testing.T) {}
